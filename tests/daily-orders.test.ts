import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {PGlite} from '@electric-sql/pglite';
import {assemble,sendDaily,yesterday} from '../src/services/daily-orders.ts';
import {dailyPdf} from '../src/services/daily-pdf.ts';
import {createCloudHandler} from '../src/cloud-api.ts';

const date='2026-12-15',now=Date.parse('2026-12-16T06:00Z');
const row=(id:string,branch:string,source_type:string,source_id:string,brand='Kabab Fareej')=>({id,brand,branch,source_type,source_id});
const roster=[row('a','Twar','performance:talabat','1'),row('a','Twar','performance:keeta','2'),row('a','Twar','rating:noon','NOON;3;4'),row('a','Twar','rating:deliveroo','DELIVEROO;5;6')];
const point=(orders:number|null,complete=true,day=date,observedAt='2026-12-16T06:00:00Z',sales:number|null=null)=>({date:day,orders,complete,sales,observedAt,revision:'1'});
const series=[{key:'talabat:1',points:[point(0)]},{key:'keeta:2',points:[point(8)]},{key:'noon:NOON;3;4',points:[point(10,false)]},{key:'deliveroo:DELIVEROO;5;6',points:[point(12,true,'2026-12-14')]}];

test('Dubai midnight rolls yesterday over',()=>{
 assert.equal(yesterday(Date.parse('2026-12-15T20:00Z')),date);
 assert.equal(yesterday(Date.parse('2026-12-15T19:59Z')),'2026-12-14');
});
test('confirmed zero shows 0; incomplete, other-day and ambiguous evidence stay unavailable',()=>{
 assert.deepEqual(assemble(date,roster,series).rows[0]?.counts,[0,8,null,null,null,null]);
 assert.equal(assemble(date,[...roster,row('a','Twar','performance:talabat','9')],series).rows[0]?.counts[0],null);
 assert.equal(assemble(date,roster,[{key:'talabat:1',points:[point(3),point(4)]}]).rows[0]?.counts[0],null);
});
test('all-zero Keeta and Noon snapshots are placeholders; a zero beside real activity is confirmed',()=>{
 const two=[row('a','Twar','performance:keeta','2'),row('b','Wasl','performance:keeta','3')];
 const counts=(a:number,b:number)=>assemble(date,two,[{key:'keeta:2',lineage:'A',points:[point(a)]},{key:'keeta:3',lineage:'A',points:[point(b)]}]).rows.map(r=>r.counts[1]);
 assert.deepEqual(counts(0,0),[null,null]);
 assert.deepEqual(counts(0,4),[0,4]);
});
test('approved display names share a row without hiding a second store',()=>{
 const same=[row('a','Barsha','performance:keeta','2'),row('b','Al Barsha','performance:talabat','1')];
 // A matching name alone never merges two records.
 assert.equal(assemble(date,same,series).rows.length,2);
 const two=same.map(r=>({...r,id:'a'}));
 assert.deepEqual(assemble(date,two,series).rows.map(r=>[r.branch,r.counts.slice(0,2)]),[['Barsha',[0,8]]]);
 assert.equal(assemble(date,[...two,row('c','Al Barsha','performance:talabat','7')],series).rows.length,2);
 assert.equal(assemble(date,[row('d','Al Wasl','performance:talabat','1','Marwareed')],series).rows[0]?.brand,'Morwarid');
});
test('PDF separates brands, continues long brands and tolerates unusual names',()=>{
 const report=assemble(date,roster,series),a=report.rows[0]!;
 const pdf=dailyPdf({...report,failed:['Noon'],rows:[...Array(35).fill(a),{...a,brand:'B-2',branch:'Bdai’a – فرع'}]}).toString();
 assert.match(pdf,/Count 3/);
 assert.equal(pdf.slice(Number(pdf.split('startxref\n')[1]?.split('\n')[0])).slice(0,4),'xref');
 assert.match(pdf,new RegExp(Buffer.from("Bdai'a - ???").toString('hex')));
});

async function database(){
 const db=new PGlite();
 await db.exec(`CREATE TABLE dashboard_branches(id text,brand text,branch_name text,canonical_key text,display_name text,active boolean);
  CREATE TABLE dashboard_branch_sources(source_type text,source_id text,branch_id text);
  CREATE TABLE keeta_performance_period_snapshots(id text,period_from date,period_to date,observed_at timestamptz,payload jsonb);
  CREATE TABLE noon_performance_snapshots(id text,period_from date,period_to date,observed_at timestamptz,created_at timestamptz DEFAULT now(),payload jsonb);
  INSERT INTO dashboard_branches VALUES('a','Kabab Fareej','Twar','k','d',true);
  INSERT INTO dashboard_branch_sources VALUES('performance:keeta','2','a'),('rating:noon','NOON;3;4','a');`);
 await db.exec(fs.readFileSync('docs/daily-orders.sql','utf8'));
 await db.query('INSERT INTO keeta_performance_period_snapshots VALUES($1,$2,$2,$3,$4::jsonb)',['k',date,'2026-12-15T21:00Z',JSON.stringify({periodFrom:date,periodTo:date,coverage:{business:true},shops:[{shopId:'2',business:{shop_valid_order_num:'8'}}]})]);
 const noon=(id:string,at:string,count:number)=>db.query('INSERT INTO noon_performance_snapshots(id,period_from,period_to,observed_at,payload) VALUES($1,$2,$2,$3,$4::jsonb)',[id,date,at,JSON.stringify({period:{startDate:date,endDate:date},reports:[{scope:'STORE',restaurantId:3,outletCode:4,dashboard:{startDate:date,endDate:date,salesInsights:{mainInsights:{ordersCount:count,revenue:1}}}}]})]);
 const q=(query:any)=>db.query<any>(query.text,query.values);
 return {db,noon,handle:{query:q}};
}
const env={TELEGRAM_BOT_TOKEN:'1:abc',TELEGRAM_CHAT_ID:'-1',NOON_RATINGS_ENABLED:'true'};

test('saved sources: a Noon day saved before the morning refresh is not final',async()=>{
 const {db,noon,handle}=await database();
 const sent:FormData[]=[],fetcher=(async(_u:any,init:any)=>{sent.push(init.body);return new Response('{"ok":true}');}) as typeof fetch;
 await noon('1','2026-12-15T08:37Z',5);
 await noon('early','2026-12-16T03:00Z',2);
 const {dailyOrders}=await import('../src/services/daily-orders.ts');
 assert.deepEqual((await dailyOrders(env,now,handle)).rows[0]?.counts.slice(1,3),[8,null]);
 await noon('2','2026-12-16T05:40Z',11);
 assert.deepEqual((await dailyOrders(env,now,handle)).rows[0]?.counts.slice(1,3),[8,11]);
 assert.deepEqual(await sendDaily(env,fetcher,now,handle),{sent:true});
 assert.deepEqual(await sendDaily(env,fetcher,now,handle),{duplicate:true});
 assert.equal(sent.length,1);
 await db.close();
});
test('a failed send keeps the claim unconfirmed and is not repeated',async()=>{
 const {db,handle}=await database();
 let calls=0;const fetcher=(async()=>{calls++;return new Response('{}',{status:500});}) as typeof fetch;
 await assert.rejects(sendDaily(env,fetcher,now,handle),/DELIVERY/);
 assert.deepEqual(await sendDaily(env,fetcher,now,handle),{duplicate:true});
 assert.equal(calls,1);
 assert.equal((await db.query<any>('SELECT sent_at FROM dashboard_daily_order_delivery')).rows[0].sent_at,null);
 await db.close();
});
test('cron route refuses requests without the exact secret before any read',async()=>{
 for(const [secret,header] of [[undefined,'Bearer undefined'],['s'.repeat(40),'Bearer wrong'],['s'.repeat(40),undefined]]){
  const handler=createCloudHandler('config',{CRON_SECRET:secret});
  let status=0;const response:any={setHeader(){},end(){status=this.statusCode;}};
  await handler({method:'GET',url:'/api/config?dailyOrders=1',headers:{authorization:header}} as any,response);
  assert.equal(status,403);
 }
});
test('daily orders dataset is admin only with all four performance grants',async()=>{
 for(const user of [{role:'viewer',features:null},{role:'admin',features:['talabat.performance']}]){
  const handler=createCloudHandler('performance',{},fetch,(async()=>({...user,id:'u',scopes:[],isOwner:false})) as any);
  let status=0;const response:any={setHeader(){},end(){status=this.statusCode;}};
  await handler({method:'GET',url:'/api/dashboard/performance/latest?dataset=daily-orders',headers:{}} as any,response);
  assert.equal(status,403);
 }
});

import {validatedDailySeries} from '../src/services/order-emergency-reader.ts';
test('Keeta zeros require valid activity from the same account and revision',()=>{
 const a={key:'keeta:1',lineage:'A',points:[point(0)]};
 const valid=(p:ReturnType<typeof point>,lineage='A')=>validatedDailySeries([a,{key:'keeta:2',lineage,points:[p]}])[0]?.points[0]?.complete;
 assert.equal(valid(point(null)),false);
 assert.equal(valid(point(2,false)),false);
 assert.equal(valid(point(2),'B'),false);
 assert.equal(valid({...point(2),revision:'other'}),false);
 assert.equal(valid(point(2)),true);
});
test('Noon rejects partial positive before Dubai cutoff',()=>{
 const check=(time:string)=>validatedDailySeries([{key:'noon:1',points:[point(2,true,date,'2026-12-16T'+time+'+04:00')]}])[0]?.points[0]?.complete;
 assert.equal(check('09:29:59'),false);
 assert.equal(check('09:30:00'),true);
});
