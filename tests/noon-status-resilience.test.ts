import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {PGlite} from '@electric-sql/pglite';
import {enqueueNoonPerformance,requestStatus} from '../src/services/noon-performance-requests.ts';

// Synthetic values only.
const period={startDate:'2026-05-09',endDate:'2026-05-09'};
const row=(status:string,error_code:string|null=null)=>({rows:[{status,error_code,updated_at:new Date().toISOString()}]});
const timeout=()=>Object.assign(Error('Query read timeout'),{code:'57014'});
const missingTable=()=>Object.assign(Error('missing'),{code:'42P01'});
/** `requests` and `snapshots` answer the two lookups; an Error is thrown. */
const db=(requests:any,snapshots:any)=>({query:async(q:any)=>{const answer=q.text.includes('noon_performance_snapshots')?snapshots:requests;if(answer instanceof Error)throw answer;return answer;}});

test('a failed lookup is unknown: neither a failed collection nor a complete one, and nothing is thrown',async()=>{
 for(const failure of [timeout(),Error('connection lost')]){
  assert.deepEqual(await requestStatus(period,db(failure,{rows:[]})),{status:'UNKNOWN',errorCode:'STATUS_UNAVAILABLE'},failure.message);
  assert.deepEqual(await requestStatus(period,db(row('COMPLETE'),failure)),{status:'UNKNOWN',errorCode:'EVIDENCE_UNAVAILABLE'},failure.message);
 }
 assert.deepEqual(await requestStatus(period,db(row('COMPLETE'),missingTable())),{status:'UNKNOWN',errorCode:'EVIDENCE_UNAVAILABLE'});
 assert.equal(await requestStatus(period,db(missingTable(),{rows:[]})),null,'no request table yet');
});

test('missing evidence is told apart from unconfirmed and unavailable evidence',async()=>{
 assert.deepEqual(await requestStatus(period,db(row('COMPLETE'),{rows:[]})),{status:'FAILED',errorCode:'EVIDENCE_MISSING'});
 const partial={rows:[{observed_at:'2026-05-10T06:00:00.000Z',payload_observed_at:'2026-05-10T06:00:00.000Z',period_from:period.startDate,period_to:period.endDate,reports:[]}]};
 assert.deepEqual(await requestStatus(period,db(row('COMPLETE'),partial)),{status:'FAILED',errorCode:'EVIDENCE_NOT_CONFIRMED'});
 assert.deepEqual(await requestStatus(period,db(row('FAILED','DAY_NOT_READY'),timeout())),{status:'FAILED',errorCode:'DAY_NOT_READY'},'no second lookup');
});

test('a new request is never answered from cache when its check fails',async()=>{
 const real=new PGlite();
 await real.exec('CREATE TABLE noon_performance_snapshots(id uuid PRIMARY KEY,observed_at timestamptz,period_from date,period_to date,payload jsonb,created_at timestamptz)');
 for(const failure of [timeout(),Error('connection lost'),missingTable()]){
  let dispatched=0;
  const query=async(text:string,values?:unknown[])=>{if(text.includes('FROM noon_performance_snapshots'))throw failure;return real.query(text,values as any[]) as Promise<{rows:any[]}>;};
  const pool={query,connect:async()=>({query,release(){}})};
  await assert.rejects(enqueueNoonPerformance({id:'u1',role:'admin'} as any,period,{NOON_GITHUB_DISPATCH_TOKEN:'fixture'},(async()=>{dispatched++;return new Response(null,{status:204});}) as typeof fetch,pool),/REQUEST_SAVE_FAILED/);
  assert.equal(dispatched,0);
  const table=await real.query<{n:string|null}>("SELECT to_regclass('noon_performance_requests')::text AS n");
  if(table.rows[0].n)assert.equal((await real.query('SELECT 1 FROM noon_performance_requests')).rows.length,0);
 }
});

test('saved figures stay on the page whatever the status lookup said',async()=>{
 const snapshot=JSON.parse(fs.readFileSync('tests/fixtures/noon-performance-synthetic.json','utf8'));
 const main:any={innerHTML:'',querySelectorAll:()=>[],querySelector:()=>null},element={addEventListener(){},onclick:null,oninput:null,onchange:null,value:'',focus(){},setSelectionRange(){}};
 const context:any={Intl,Date,Map,Set,Math,Number,JSON,URLSearchParams,console,setTimeout:()=>0,clearTimeout(){},escapeHtml:(v:any)=>String(v??''),noonSessionWarning:()=>'',storeIdentity:(r:any)=>({displayName:r.storeName,branch:r.storeName}),BranchLabels:{full:String},ago:()=>'now',formatTime:String,refreshState:{querySelector:()=>({})},state:{tab:'noon-performance'},
  document:{getElementById:(id:string)=>id==='main'?main:element,querySelector:()=>element,querySelectorAll:()=>[]},main,api:async()=>context.response};
 vm.createContext(context);vm.runInContext(fs.readFileSync('public/noon-performance.js','utf8'),context);
 const render=async(request:any)=>{context.response={snapshot,request,canRequest:true,dispatchConfigured:true};main.innerHTML='';await context.renderNoonPerformance(true);return main.innerHTML as string;};
 const figures=(html:string)=>html.replace(/<section class="np-panel np-date-controls">[\s\S]*?<\/section>/,'');
 const baseline=await render(null);
 assert.ok(figures(baseline).length>500,'the saved report renders');
 for(const [code,status,expected] of [['STATUS_UNAVAILABLE','UNKNOWN','could not be read'],['EVIDENCE_UNAVAILABLE','UNKNOWN','could not be checked'],['EVIDENCE_MISSING','FAILED','not available yet'],
   ['EVIDENCE_NOT_CONFIRMED','FAILED','did not confirm'],['DAY_PARTIAL','FAILED','did not confirm'],['DAY_NOT_READY','FAILED','before 09:30 Dubai'],['DISPATCH_FAILED','FAILED','failed or timed out']]){
  const html=await render({status,errorCode:code});
  assert.ok(html.includes(expected),code);
  if(code!=='DISPATCH_FAILED')assert.ok(!html.includes('failed or timed out'),code);
  assert.equal(figures(html),figures(baseline),code);
 }
});
