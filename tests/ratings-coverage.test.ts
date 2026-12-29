import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {PGlite} from '@electric-sql/pglite';
import {authDatabase} from '../src/auth.ts';
import {scopeRatings} from '../src/services/branch-identity.ts';

// Synthetic values; only the store IDs are real.
const latest='2026-12-29T06:00:00.000Z',earlier='2026-12-28T06:00:00.000Z';
function browser(){
 const c:any=vm.createContext({Intl,Date});
 for(const file of ['branch-labels.js','data-trust.js'])vm.runInContext(fs.readFileSync('public/'+file,'utf8'),c);
 const app=fs.readFileSync('public/app.js','utf8');
 vm.runInContext(app.slice(app.indexOf('const endedStatus'),app.indexOf('// Their own rows stay reachable'))+';globalThis.currentRatings=currentRatings',c);
 return c;
}
const row=(platform:string,id:string,extra:any={})=>({platform,storeIdentityKey:id,storeName:'Store '+id,rating:4.5,timestamp:latest,syncTimestamp:latest,carriedForward:false,...extra});
const response=(platform:string,ratings:any[],extra:any={})=>({ratings,storeCount:ratings.length,platforms:[{platform,state:'SUCCESS',syncTimestamp:latest,ratings,storeCount:ratings.length,...extra}]});
const plain=(value:unknown)=>JSON.parse(JSON.stringify(value));
const summary=(html:string)=>html.slice(html.indexOf('<summary'),html.indexOf('</summary>'));

test('Talabat separates rated, unrated and absent stores, keeps each observation time and claims no ratio',()=>{
 const api=browser().DataTrust;
 const data=response('talabat',[row('talabat','TB_AE;1'),row('talabat','TB_AE;2',{rating:null}),row('talabat','TB_AE;1125665',{timestamp:earlier}),row('talabat','TB_AE;1125666')]);
 const [model]=api.ratingRows(data,()=>'LIVE');
 assert.deepEqual(plain(model.coverage),{rated:2,unrated:1,old:0,absent:1});
 assert.equal(model.sources.absent[0].observedAt,earlier);
 assert.equal(api.missedRun(data.ratings[2],data.platforms[0]),true);
 assert.equal(api.missedRun(data.ratings[3],data.platforms[0]),false);
 const html=api.render([model]);
 assert.match(summary(html),/Rated in latest run: 2 · Checked, no rating: 1 · Not in latest run: 1/);
 assert.match(summary(html),/Freshness<\/b> · Within freshness window/);
 assert.doesNotMatch(summary(html),/\d\/\d|%|Complete snapshot/);
 assert.match(html,/a store never saved cannot be detected/);
 assert.match(html,/Kabab Al Sham, Fujairah<\/bdi> <small>last observed 28 /);
});

test('Keeta shows carried-forward values as old, cannot detect absent stores and claims no ratio',()=>{
 const api=browser().DataTrust;
 const data=response('keeta',[row('keeta','KEETA;1'),row('keeta','KEETA;2',{timestamp:earlier,carriedForward:true}),row('keeta','KEETA;3',{rating:null})]);
 const [model]=api.ratingRows(data);
 assert.deepEqual(plain(model.coverage),{rated:1,unrated:1,old:1,absent:0});
 const html=api.render([model]);
 assert.match(html,/Not in latest run<\/dt><dd>Cannot be detected/);
 assert.doesNotMatch(summary(html),/\d\/\d|%|Complete snapshot/);
 assert.match(api.render([model],{language:'fa'}),/قابل تشخیص نیست/);
});

test('a late Keeta account marks only its own stores as old',()=>{
 const api=browser().DataTrust,hoursAgo=(n:number)=>new Date(Date.parse(latest)-n*3600000).toISOString();
 const health=(p:any)=>Date.parse(latest)-Date.parse(p.syncTimestamp)>48*3600000?'STALE':'LIVE';
 const data=response('keeta',[row('keeta','KEETA;1',{timestamp:hoursAgo(5),syncTimestamp:hoursAgo(5)}),row('keeta','KEETA;2',{timestamp:hoursAgo(60),syncTimestamp:hoursAgo(60)})],{syncTimestamp:hoursAgo(60)});
 const [model]=api.ratingRows(data,health);
 assert.deepEqual(plain(model.coverage),{rated:1,unrated:0,old:1,absent:0});
 assert.deepEqual(plain(model.sources.old),[{name:'Store KEETA;2',observedAt:hoursAgo(60)}]);
 const noon=api.ratingRows(response('noon',[row('noon','1',{syncTimestamp:hoursAgo(60)})]),health)[0];
 assert.equal(noon.coverage.old,0);
});

test('Noon and Deliveroo state a complete snapshot only for a saved snapshot',()=>{
 const api=browser().DataTrust;
 for(const platform of ['noon','deliveroo']){
  const html=api.render(api.ratingRows(response(platform,[row(platform,'1'),row(platform,'2',{rating:null})])));
  assert.match(summary(html),/Complete snapshot, authorized stores: 2/);
  const failed=api.render(api.ratingRows(response(platform,[],{state:'ERROR',syncTimestamp:null})));
  assert.match(failed,/Read failed/);assert.doesNotMatch(summary(failed),/\d\/\d/);
 }
});

test('freshness and coverage are flagged independently',()=>{
 const api=browser().DataTrust;
 const stale=summary(api.render(api.ratingRows(response('noon',[row('noon','1')]),()=>'STALE')));
 assert.match(stale,/<span class=""><b>Ratings/);assert.match(stale,/<span class="dt-attention"><b>Freshness/);
 const gap=summary(api.render(api.ratingRows(response('talabat',[row('talabat','1'),row('talabat','2',{timestamp:earlier})]),()=>'LIVE')));
 assert.match(gap,/<span class="dt-attention"><b>Ratings/);assert.match(gap,/<span class=""><b>Freshness/);
});

test('a restricted user sees only authorised, active and operating sources in counts and details',async()=>{
 const previous=process.env.DATABASE_URL;process.env.DATABASE_URL='postgres://test:test@127.0.0.1/test';
 const db=new PGlite(),pool:any=authDatabase(),original=pool.query;
 pool.query=async(query:any,values?:unknown[])=>{const r=await db.query(typeof query==='string'?query:query.text,(typeof query==='string'?values:query.values)??[]);return {rows:r.rows,rowCount:r.rows.length};};
 try{
  await db.exec(`CREATE TABLE dashboard_branches(id text PRIMARY KEY,canonical_key text NOT NULL UNIQUE,brand text NOT NULL,branch_name text NOT NULL,display_name text NOT NULL,active boolean NOT NULL DEFAULT true);
   CREATE TABLE dashboard_branch_sources(source_type text NOT NULL,source_id text NOT NULL,branch_id text NOT NULL REFERENCES dashboard_branches(id),source_name text NOT NULL,last_seen_at timestamptz NOT NULL DEFAULT now(),PRIMARY KEY(source_type,source_id));`);
  const ratings=[
   row('talabat','TB_AE;1',{storeName:'Kabab Fareej, Alpha',timestamp:earlier}),
   row('talabat','TB_AE;2',{storeName:'Leekh, Hidden',timestamp:earlier}),
   row('talabat','TB_AE;781834',{storeName:'Kabab Fareej, Ended',timestamp:earlier}),
   row('talabat','TB_AE;3',{storeName:'Kabab Fareej, Inactive',timestamp:earlier})
  ];
  const data=()=>response('talabat',ratings),c=browser();
  const admin:any={id:'a',role:'admin',scopes:[],features:null};
  await scopeRatings(data(),admin);
  await db.query("UPDATE dashboard_branches SET active=false WHERE branch_name='Inactive'");
  const manager:any={id:'m',role:'branch_manager',scopes:[{type:'brand',key:'Kabab Fareej'}],features:['talabat.ratings']};
  const scoped=c.currentRatings(await scopeRatings(data(),manager));
  const [model]=c.DataTrust.ratingRows(scoped);
  assert.equal(model.count,1);assert.deepEqual(plain(model.coverage),{rated:0,unrated:0,old:0,absent:1});
  assert.doesNotMatch(c.DataTrust.render([model]),/Hidden|Ended|Inactive/);
 }finally{pool.query=original;if(previous===undefined)delete process.env.DATABASE_URL;else process.env.DATABASE_URL=previous;await db.close();}
});
