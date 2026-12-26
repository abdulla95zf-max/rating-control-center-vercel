import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const context:any={};vm.createContext(context);vm.runInContext(fs.readFileSync('public/branch-labels.js','utf8'),context);vm.runInContext(fs.readFileSync('public/branch-brief.js','utf8'),context);
const core=context.BranchBriefCore;
const row=(brand='Kabab Fareej',branch='Ajman',extra={})=>({identity:'TB_AE;123',brand,branch,name:brand+' — '+branch,eligible:true,current:{sales:800,orders:20},previous:{sales:1000,orders:25},...extra});
const report=(rows:any[])=>({platforms:[{platform:'talabat',state:'SUCCESS',rows}]});
test('alert navigation requires matching the registered branch and exact platform source',()=>{
 const source={platform:'talabat',identity:'TB_AE;123',canonicalKey:'kabab fareej|ajman',brand:'Kabab Fareej',branch:'Ajman',storeName:'Kabab Fareej — Ajman'};
 const coverage={state:'KNOWN',sources:[source]},target={platform:'talabat',key:'talabat:123',branchKey:source.canonicalKey};
 const groups=core.catalog({...report([row()]),platformCoverage:coverage});
 assert.equal(core.emergencySelection(groups,target).entry.row.identity,'TB_AE;123');
 assert.equal(core.emergencySelection(groups,{...target,key:'talabat:999'}),null);
 assert.equal(core.emergencySelection(groups,{...target,branchKey:'different|ajman'}),null);
 const duplicate=core.catalog({...report([row(),row('Kabab Fareej','Ajman',{identity:'TB_AE;999'})]),platformCoverage:coverage});
 assert.equal(core.emergencySelection(duplicate,target),null);
 const gap=core.catalog({...report([]),platformCoverage:coverage});
 assert.equal(core.emergencySelection(gap,target).entry.row.reason,'BRANCH_COMPARISON_UNAVAILABLE');
});
test('Branch Lens resolves a Persian request only to the unique authorized brand and branch',()=>{
 const groups=core.catalog(report([row(),row('FRB Kabab'),row('Kabab Fareej','Hoshi')]));
 assert.equal(core.find(groups,'برام شعبه عجمان کباب فریج رو تحلیل کن').length,1);
 assert.equal(core.find(groups,'برام شعبه عجمان کباب فریج رو تحلیل کن')[0].name,'Kabab Fareej — Ajman');
 assert.equal(core.find(groups,'عجمان').length,2);
 assert.equal(core.find(groups,'Analyze Kabab Fareej Ajman')[0].name,'Kabab Fareej — Ajman');
 assert.equal(core.find(groups,'کباب شام عجمان').length,0);
 assert.equal(core.find(groups,'unknown unauthorized store').length,0);
});

test('alert navigation keeps exact source scope across approved cross-platform display aliases',()=>{
 const sources=[{platform:'talabat',identity:'TB_AE;729488',canonicalKey:'frb kabab|al hamidiya 2',brand:'FRB Kabab',branch:'Ajman',storeName:'FRB Kabab — Ajman'},
 {platform:'keeta',identity:'KEETA;1644169480',canonicalKey:'frb kabab|ajman',brand:'FRB Kabab',branch:'Ajman',storeName:'FRB Kabab — Ajman'}];
 const groups=core.catalog({...report([row('FRB Kabab','Ajman',{identity:'TB_AE;729488'})]),platformCoverage:{state:'KNOWN',sources}});
 const target={platform:'talabat',key:'talabat:729488',branchKey:'frb kabab|al hamidiya 2'};
 assert.equal(core.emergencySelection(groups,target)?.entry.row.identity,'TB_AE;729488');
 const conflict=core.catalog({...report([row('FRB Kabab','Ajman',{identity:'TB_AE;729488'})]),platformCoverage:{state:'KNOWN',sources:[...sources,{...sources[0],canonicalKey:'another|branch'}]}});
 assert.equal(core.emergencySelection(conflict,target),null);
});
test('same-platform branch collisions are not merged into a trusted comparison',()=>{
 const groups=core.catalog(report([row(),row('Kabab Fareej','Ajman',{identity:'TB_AE;999'})]));
 assert.equal(groups.length,1);assert.equal(groups[0].entries.length,2);
 assert.equal(core.assess(groups[0].entries[0],groups[0].entries).valid,false);
 assert.equal(core.assess(groups[0].entries[0],groups[0].entries).reason,'SOURCE_AMBIGUOUS');
});
test('comparison recomputes change, preserves zero, and never turns missing metrics into a decline',()=>{
 const entry={platform:'noon',state:'SUCCESS',row:row('Kabab Fareej','Ajman',{delta:999999,current:{sales:0,orders:0},previous:{sales:1000,orders:25}})};
 const known=core.assess(entry,[entry]);assert.equal(known.valid,true);assert.equal(known.change,-1000);assert.equal(known.percent,-100);assert.equal(known.small,true);
 const missing={...entry,row:{...entry.row,current:{sales:null,orders:0}}};assert.equal(core.assess(missing,[missing]).valid,false);assert.equal(core.assess(missing,[missing]).change,null);
 const excluded={...entry,row:{...entry.row,eligible:false,reason:'COLLECTION_STALE'}};assert.equal(core.assess(excluded,[excluded]).valid,false);
 const failed={...entry,state:'ERROR'};assert.equal(core.assess(failed,[failed]).valid,false);
 const zeroBaseline={...entry,row:{...entry.row,current:{sales:200,orders:4},previous:{sales:0,orders:0}}};assert.equal(core.assess(zeroBaseline,[zeroBaseline]).percent,null);
});
test('source groups retain separate platforms, source identities, and evidence without inventing a total',()=>{
 const data={platforms:[{platform:'talabat',state:'SUCCESS',rows:[row()]},{platform:'keeta',state:'SUCCESS',rows:[row('Kabab Fareej','Ajman',{identity:'KEETA;77'})]}]};
 const group=core.catalog(data)[0];assert.deepEqual(Array.from(group.entries,(x:any)=>x.row.identity),['TB_AE;123','KEETA;77']);assert.equal(group.total,undefined);
});
test('ratings match the selected canonical brand and location without mixing nearby stores',()=>{
 context.storeIdentity=(r:any)=>{const [brand,branch]=r.storeName.split(' — ');return {brand,branch};};
 const group=core.catalog(report([row()]))[0];
 const response={ratings:[{storeName:'Kabab Fareej — Ajman',rating:4.1},{storeName:'FRB Kabab — Ajman',rating:4.8},{storeName:'Kabab Fareej — Hoshi',rating:3.9}]};
 const selected=core.ratingsFor(response,group);assert.equal(selected.length,1);assert.equal(selected[0].rating,4.1);
});

test('brand cards honor the requested priority and branch choices stay within the selected authorized brand',()=>{
 const groups=core.catalog(report([row('Morwarid','RAK'),row('FRB Kabab','Hoshi'),row('Kabab Fareej','Ajman'),row('FRB Shawarma','Barsha'),row('Kabab Fareej','Al Qusais')]));
 assert.deepEqual(Array.from(core.brands(groups)),['Kabab Fareej','FRB Shawarma','FRB Kabab','Morwarid']);
 assert.deepEqual(Array.from(core.branches(groups,'Kabab Fareej'),(g:any)=>g.branch),['Ajman','Al Qusais']);
 assert.equal(core.branches(groups,'Unauthorized brand').length,0);
 assert.equal(core.branches(groups,'FRB Kabab')[0].entries[0].row.identity,'TB_AE;123');
});

test('failed sales sources cannot erase authorized rating-directory brands or silently remove a platform',()=>{
 const data={platforms:[{platform:'talabat',state:'ERROR',errorCode:'HISTORY_READ_TIMEOUT',rows:[]},{platform:'keeta',state:'SUCCESS',rows:[row()]}]};
 const ratings={ratings:[{platform:'talabat',storeName:'Kabab Fareej — Ajman'},{platform:'keeta',storeName:'FRB Shawarma — Barsha'}]};
 const groups=core.catalog(data,ratings);
 assert.equal(groups.length,2);
 const fareej=groups.find((g:any)=>g.brand==='Kabab Fareej');
 assert.deepEqual(Array.from(fareej.entries,(e:any)=>e.platform).sort(),['keeta','talabat']);
 const missing=fareej.entries.find((e:any)=>e.platform==='talabat');
 assert.equal(missing.row.reason,'HISTORY_READ_TIMEOUT');assert.equal(core.assess(missing,fareej.entries).valid,false);assert.equal(missing.row.current.sales,null);assert.equal(missing.row.identity,undefined);
 const shawarma=groups.find((g:any)=>g.brand==='FRB Shawarma');assert.equal(shawarma.entries.length,1);assert.ok(shawarma.entries.every((e:any)=>!core.assess(e,shawarma.entries).valid));
 assert.equal(core.catalog(data,{ratings:[]}).length,1);
});

test('Lens keeps failed registered sources but does not manufacture unconnected platform slots',()=>{
 context.storeIdentity=(r:any)=>{const [brand,branch]=r.storeName.split(' — ');return {brand,branch};};
 const data:any={platforms:[{platform:'talabat',state:'SUCCESS',rows:[row('Kabab Al Sham','Al Twar')]},{platform:'keeta',state:'ERROR',errorCode:'SOURCE_READ_FAILED',rows:[]}],platformCoverage:{state:'KNOWN',sources:[{platform:'keeta',storeName:'Kabab Al Sham — Al Twar'}]}};
 const groups=core.catalog(data,{ratings:[]}),group=groups[0];
 assert.deepEqual(Array.from(group.entries,(e:any)=>e.platform),['talabat','keeta']);
 assert.equal(group.entries[1].row.reason,'SOURCE_READ_FAILED');assert.equal(group.coverageKnown,true);
 data.platformCoverage={state:'UNKNOWN',sources:[]};
 const unknown=core.catalog(data,{ratings:[]})[0];assert.equal(unknown.coverageKnown,false);assert.equal(unknown.entries.length,1);
 data.platformCoverage={state:'KNOWN',sources:[{platform:'talabat',identity:'TB_AE;123',branchId:'registered',canonicalKey:'old|label',brand:'Old label',branch:'Old',storeName:'Unrecognized historical label'}]};
 const renamed=core.catalog(data,{ratings:[]});assert.equal(renamed.length,1);assert.equal(renamed[0].brand,'Kabab Al Sham');assert.equal(renamed[0].coverageKnown,true);
});

