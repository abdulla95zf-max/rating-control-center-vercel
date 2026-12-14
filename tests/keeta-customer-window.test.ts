import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import {scopeKeetaSnapshot} from '../src/services/keeta-snapshot-scope.ts';
import {mergeKeetaAccounts} from '../src/services/keeta-account-merge.ts';
import {readKeetaGrowth} from '../src/services/growth.ts';

// Synthetic fixtures only. One-day Order/New/Existing customers have an unverified data window.
const LABEL='Data window not verified';
function ui(){const c=vm.createContext({Intl,escapeHtml:(s:string)=>s,storeIdentity:(s:any)=>({displayName:s.storeName})});vm.runInContext(fs.readFileSync(new URL('../public/keeta-performance.js',import.meta.url),'utf8'),c);return {run:(s:string)=>vm.runInContext(s,c),set:(s:any)=>{c.snap=s;}};}
const metric=(code:string,value:string|null,previous:string)=>({code,value,popValues:[previous],popValue:'9%'});
const cards=(prefix:string,values:(string|null)[])=>({
 pay:[metric(prefix+'txn_user_num',values[0]!,'801'),metric(prefix+'new_user_num',values[1]!,'802'),metric(prefix+'regular_user_num',values[2]!,'803')],
 frequency:[metric(prefix+'repurchase_user_rate_30d','31%','29%')],
 conversion:[metric('shop_expose_entry_cvr','12%','11%')],
});
const period=(from:string,to:string)=>({periodFrom:from,periodTo:to,comparisonFrom:'2026-11-01',comparisonTo:'2026-11-07'});
const daily=()=>period('2026-12-12','2026-12-12');
const snapshot=(dates:any=daily(),values:(string|null)[]=['911','912','913']):any=>({...dates,shops:[{shopId:'1',shopName:'Branch 1'}],
 customers:{...cards('shop_brand_',values),byShop:[{shopId:'1',...cards('shop_merchant_',values)}]},items:[],itemsByShop:[]});
function render(snap:any,shop='all',mode='overview'){const u=ui();u.set(snap);u.run(`keetaPerformanceState.customerShop='${shop}';keetaPerformanceState.customerMode='${mode}'`);return u.run('kpCustomers(snap)') as string;}
const kpis=(html:string)=>[...html.matchAll(/<article class="kpi-card">.*?<\/article>/g)].map(m=>m[0]);
const mix=(html:string)=>html.match(/<h3>Customer mix<\/h3>.*?<\/article>/)![0];
const reading=(html:string)=>html.match(/<aside class="kp-insights">.*?<\/aside>/)![0];
const cells=(html:string)=>[...html.matchAll(/<td data-label="([^"]+)"[^>]*>(.*?)<\/td>/g)].map(m=>({label:m[1]!,body:m[2]!}));

test('one-day report: the three customer values keep their value, get the label and lose every comparison',()=>{
 for(const shop of ['all','1']){
  const html=render(snapshot(),shop),[orders,fresh,existing,reorder]=kpis(html);
  for(const [card,value] of [[orders,'911'],[fresh,'912'],[existing,'913']] as const){
   assert.match(card!,new RegExp('>'+value+'<'));assert.ok(card!.includes(LABEL));assert.doesNotMatch(card!,/Prev|kp-change|[↑↓→]|80\d/);
  }
  assert.ok(!reorder!.includes(LABEL));assert.match(reorder!,/Prev 29%/);
  const chart=mix(html);assert.match(chart,/>912</);assert.match(chart,/>913</);assert.equal(chart.split(LABEL).length-1,2);
  assert.doesNotMatch(chart,/Previous|80\d|kp-bar|<progress|<svg/i);
  const text=reading(html);assert.ok(text.includes(LABEL));assert.doesNotMatch(text,/increased|decreased|unchanged|by \d/);
  assert.match(text,/Stage comparisons|stages with sufficient/);
  // Conversion keeps its own comparison.
  assert.match(html,/Previous 11%/);
 }
});

test('one-day table: labels only on the three customer columns, sorting values unchanged',()=>{
 const rows=cells(render(snapshot(),'all','table'));
 for(const [label,value] of [['Order customers','911'],['New customers','912'],['Existing customers','913']]){
  const cell=rows.find(c=>c.label===label)!;assert.ok(cell.body.includes(LABEL));assert.match(cell.body,new RegExp('>'+value+'<'));assert.doesNotMatch(cell.body,/Prev|kp-change/);
 }
 for(const cell of rows.filter(c=>!/customers$/.test(c.label)||/funnel|Exposure|Visit|Cart|Checkout/.test(c.label)))assert.ok(!cell.body.includes(LABEL),cell.label);
 assert.match(rows.find(c=>c.label==='30-day reorder rate')!.body,/Prev 29%/);
 assert.match(render(snapshot(),'all','table'),/data-sort-value="911"/);
});

test('unknown stays unknown, never zero, and the saved snapshot is not modified',()=>{
 const snap=snapshot(daily(),[null,null,null]),before=JSON.stringify(snap),html=render(snap,'1')+render(snap,'1','table');
 for(const card of kpis(html).slice(0,3)){assert.match(card,/kpi-value">—</);assert.ok(card.includes(LABEL));}
 assert.doesNotMatch(mix(html),/>0</);assert.equal(JSON.stringify(snap),before);
});

test('one-day coverage line never calls the customer dataset complete',()=>{
 const snap=snapshot();snap.coverageView={version:1,brand:null,shops:[{shopId:'1',pay:'AVAILABLE',frequency:'AVAILABLE',conversion:'AVAILABLE'}]};
 const line=render(snap,'1').match(/<p class="kp-scope-note" data-branch-coverage>.*?<\/p>/)![0];
 assert.match(line,/Order customers: 1 of 1 received/);assert.ok(line.includes(LABEL));
 assert.match(line,/Order frequency: 1 of 1 complete/);assert.match(line,/Conversion: 1 of 1 complete/);
});

test('old reports without coverage fields or with a missing period are labeled too',()=>{
 const old=snapshot(period('2026-09-01','2026-09-01'));assert.equal(old.coverageView,undefined);
 const noPeriod=snapshot();delete noPeriod.periodFrom;
 for(const snap of [old,noPeriod])for(const card of kpis(render(snap)).slice(0,3))assert.ok(card.includes(LABEL));
});

test('multi-day reports keep comparisons, bars and completeness, with no label',()=>{
 for(const dates of [period('2026-12-06','2026-12-12'),period('2026-11-13','2026-12-12')]){
  const snap=snapshot(dates);snap.coverageView={version:1,brand:null,shops:[{shopId:'1',pay:'AVAILABLE',frequency:'AVAILABLE',conversion:'AVAILABLE'}]};
  const html=render(snap,'1')+render(snap,'1','table');
  assert.ok(!html.includes(LABEL));assert.doesNotMatch(html,/data-window|Data window|kp-unverified/);
  assert.match(html,/Prev 801/);assert.match(html,/Previous New customers/);assert.match(html,/Order customers increased by 110/);assert.match(html,/Order customers: 1 of 1 complete/);
 }
});

test('merged, single-account, brand, branch and restricted views all carry the label',()=>{
 const account=(accountKey:string,shopId:string)=>({accountKey,observedAt:'2026-12-13T19:00:00Z',payload:{...daily(),shops:[{shopId,shopName:'Branch '+shopId}],
  customers:{...cards('shop_brand_',['911','912','913']),byShop:[{shopId,...cards('shop_merchant_',['911','912','913'])}]},items:[],itemsByShop:[],
  coverage:{frequencyContextVerified:true,business:true,service:true,customers:1,items:false,itemStores:0}}});
 const merged=mergeKeetaAccounts([account('frb-kabab','1'),account('frb-shawarma','2')]) as any;
 const full=scopeKeetaSnapshot(merged,new Set(['1','2'])),restricted=scopeKeetaSnapshot(merged,new Set(['1']));
 for(const snap of [full,restricted]){const shop=String(snap.shops[0].shopId);for(const card of kpis(render(snap,shop)).slice(0,3)){assert.match(card,/>91\d</);assert.ok(card.includes(LABEL));}}
 const u=ui();u.set(full);u.run("keetaPerformanceState.accountFilter='frb-kabab';keetaPerformanceState.customerShop='all';keetaPerformanceState.customerMode='overview'");
 for(const card of kpis(u.run('kpCustomers(kpAccountSnapshot(snap))')).slice(0,3)){assert.match(card,/>91\d</);assert.ok(card.includes(LABEL));}
});

test('Growth keeps its seven-day guard: a one-day report yields no rows, diagnostics or history read',async()=>{
 const snap={periodFrom:'2026-12-12',periodTo:'2026-12-12',comparisonFrom:'2026-12-11',comparisonTo:'2026-12-11',observedAt:'2026-12-13T19:00:00Z',shops:snapshot().shops,customers:snapshot().customers};
 const result=await readKeetaGrowth({state:'SUCCESS',snapshot:snap},{query:async()=>assert.fail('no history read')},new Date('2026-12-14T08:00:00Z')) as any;
 assert.equal(result.errorCode,'PERIOD_NOT_COMPARABLE');assert.deepEqual(result.rows,[]);
});

test('Growth seven-day output still carries the three customer measurements',async()=>{
 const snap={periodFrom:'2026-12-06',periodTo:'2026-12-12',comparisonFrom:'2026-11-29',comparisonTo:'2026-12-05',observedAt:'2026-12-13T19:00:00Z',
  shops:[{shopId:'1',shopName:'Branch 1',business:{shop_income:'100',shop_valid_order_num:'10'},businessComparison:{from:'2026-11-29',to:'2026-12-05',sales:90,orders:9,verifiedBy:'SOURCE_CHANGE_RATIOS'}}],customers:snapshot().customers};
 const result=await readKeetaGrowth({state:'SUCCESS',snapshot:snap},{query:async()=>assert.fail('no history read')},new Date('2026-12-14T08:00:00Z')) as any;
 assert.equal(result.state,'SUCCESS');assert.equal(result.rows.length,1);
 const text=JSON.stringify(result.rows[0]);for(const value of ['911','912','913','801'])assert.ok(text.includes(value),value);
 assert.ok(!text.includes(LABEL));
});
