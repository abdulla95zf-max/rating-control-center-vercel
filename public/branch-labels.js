/* Display names only. Persisted branch IDs, scope keys and source names stay stable. */
(() => {
 const brand=value=>String(value??'').replace(/^Marwareed$/i,'Morwarid');
 // Owner-approved stores of one physical branch, matched by platform and source store ID, never by name. Display and
 // grouping only: registry records, branch keys and access grants stay separate. T=Talabat, K=Keeta, N=Noon, D=Deliveroo.
 const approvedStores={};
 const approve=(brand,branch,ids)=>{for(const [platform,id] of Object.entries(ids))approvedStores[platform+':'+id]={brand,branch};};
 // 2026-12-26
 approve('Kabab Al Sham','Fujairah',{talabat:'1125665',keeta:'1644310820'});
 approve('FRB Shawarma','Fujairah',{talabat:'1125666'});
 // 2026-12-28 registry review
 approve('Kabab Al Sham','Aweer',{talabat:'781834',keeta:'1644314388',deliveroo:'778123'});
 approve('FRB Shawarma','RAK',{talabat:'1121255',keeta:'1644394256'});
 approve('FRB Shawarma','Barsha',{talabat:'804081',keeta:'1644321538'});
 approve('FRB Shawarma','Hoshi',{talabat:'1121178',keeta:'1644329671'});
 approve('FRB Shawarma','Qusais',{talabat:'797217',keeta:'1644365349'});
 approve('FRB Shawarma','AbuDhabi',{talabat:'1103122'});
 approve('FRB Kabab','Ajman',{talabat:'729488',keeta:'1644169480',noon:'FRBKBBIEQF',deliveroo:'621379'});
 approve('FRB Kabab','RAK',{talabat:'756155',keeta:'1644331248'});
 approve('FRB Kabab','Hoshi',{talabat:'729487',keeta:'1644199440',noon:'FRBKBB74GE'});
 approve('FRB Kabab','Umm Al Daman',{talabat:'765997',keeta:'1644175437',noon:'FRBKBBS0X9'});
 approve('Kabab Fareej','Muteena',{talabat:'618588',keeta:'1644184423',noon:'KBBLFRSTOG',deliveroo:'621369'});
 approve('Taazaa Mumbai','Nahda',{talabat:'802130',keeta:'1644311496'});
 approve('Taazaa Mumbai','RAK',{talabat:'1110120',keeta:'1644335495'});
 // Source IDs arrive bare or prefixed (TB_AE;, KEETA;, NOON;restaurant;outlet, DELIVEROO;org;store).
 const sourceKey=(platform,id)=>platform+':'+String(id??'').split(';').pop();
 const approved=(platform,id)=>{const key=sourceKey(platform,id);return Object.hasOwn(approvedStores,key)?approvedStores[key]:null;};
 // Owner-confirmed relocation: this Keeta store kept its ID and moved on this Dubai calendar day. Its past belongs to the old location.
 const relocations={'1644329430':{brand:'FRB Shawarma',before:'Aweer',after:'Fujairah',date:'2026-11-01'}};
 const relocated=(platform,id)=>{const key=String(id??'').replace(/^KEETA;/,'');return platform==='keeta'&&Object.hasOwn(relocations,key)?relocations[key]:null;};
 // Calendar days are already Dubai days; timestamps are converted (UTC+4, no daylight saving).
 const day=value=>{if(typeof value==='string'&&/^\d{4}-\d{2}-\d{2}$/.test(value))return value;const at=typeof value==='string'&&value||value instanceof Date?new Date(value).getTime():NaN;return Number.isFinite(at)?new Date(at+4*3600000).toISOString().slice(0,10):null;};
 const today=()=>day(new Date());
 // period: a day, a timestamp, or {from,to} with an optional previousFrom when the view compares two periods.
 const locationIn=(move,period)=>{
  const range=period&&typeof period==='object'&&!(period instanceof Date),start=day(range?period.previousFrom??period.from:period),end=day(range?period.to:period);
  if(!start||!end)return null;
  return start>=move.date?move.after:end<move.date?move.before:move.before+' → '+move.after;
 };
 // Approved branch name for one source store, or null when the usual label applies. A relocated store without a known date keeps its saved name.
 const store=(platform,id,period)=>{const move=relocated(platform,id);return move?locationIn(move,period):approved(platform,id)?.branch??null;};
 // Explains a period which holds days from both locations; null otherwise.
 const relocationNote=(platform,id,period)=>{const move=relocated(platform,id);return move&&locationIn(move,period)===move.before+' → '+move.after?`${move.brand} moved from ${move.before} to ${move.after} on ${move.date}. Earlier dates in this view belong to ${move.before}.`:null;};
 // Which approved physical branch this store belongs to; null when no owner decision covers it.
 // The historical Aweer store is grouped with the relocated Keeta store's days there; its saved name is already Aweer.
 const historical={'talabat:797212':'FRB Shawarma|Aweer'};
 const group=(platform,id,period)=>{const name=store(platform,id,period);return name?(approved(platform,id)??relocated(platform,id)).brand+'|'+name:historical[sourceKey(platform,id)]??null;};
 // For views that show saved names: changes only the approved stores and the approved short name of Kabab Mahaleey.
 const source=(value,platform,id,period)=>{const text=String(value??'').replace(/^\s*Kabab\s+Mahaleey\s+Restaurant\b/i,'Kabab Mahaleey'),name=store(platform,id,period);return name?(approved(platform,id)??relocated(platform,id)).brand+(/[—–]/.test(text)?' — ':', ')+name:text;};
 const branch=(value,brandName='')=>{
  const original=String(value??'').trim(),key=original.toLowerCase().replace(/\bsubrub\b/g,'suburb').replace(/\bindsutrial\b/g,'industrial').replace(/[^a-z0-9]+/g,' ').trim();
  // Source-specific Shawarma names; display aliases never change persisted access keys.
  if(/^FRB\s+Shawarma$/i.test(String(brandName).trim())){
   if(key==='ajman al hamidiya')return 'Ajman';
   if(['qusais','al qusais','qusais kitchen','al qusais industrial area 1'].includes(key))return 'Qusais';
  }
  // This Taazaa Mumbai branch moved from Qusais to Nahda; its source name remains historical.
  if(/^Taazaa\s+Mumbai$/i.test(String(brandName).trim())&&['al qusais industrial area 1','al nahda'].includes(key))return 'Nahda';
  // User confirmed these two source labels identify the same FRB Kabab branch.
  if(/^FRB\s+Kabab$/i.test(String(brandName).trim())&&key==='al warqa 3')return 'Al Warqa';
  if(/^(?:aweer )?ras al khor industrial area ?3$/.test(key)||key==='aweer')return 'Aweer';
  if(['al noof','hay hoshi','al bdai a suburb','hoshi'].includes(key))return 'Hoshi';
  if(['al dhait south','al dhait rak al dhait south','rak'].includes(key))return 'RAK';
  if(['al barsha 1','al barsha','barsha'].includes(key))return 'Barsha';
  if(['oud al muteena','oud muteena','al muteena','muteena'].includes(key))return 'Muteena';
  if(['al hamidiya 2','ajman'].includes(key))return 'Ajman';
  if(['al darfrah','al dafrah','mushrif mall al dafrah'].includes(key))return 'AbuDhabi';
  return original;
 };
 const full=(value,platform,id)=>{const text=source(value,platform,id),split=text.match(/^(.+?)\s+[—–]\s+(.+)$/);return split?brand(split[1])+' — '+branch(split[2],split[1]):text.replace(/^Marwareed\b/i,'Morwarid');};
 // Stores outside current operations, by platform and source ID only. They leave current KPIs, priorities, alerts, the daily
 // PDF and the active audit; history, access grants and saved data stay. A branch is out only when all its sources are.
 // An unlisted source is active: a missing sale or rating never changes a status.
 // reportedAt: when the owner said so, not a closure date. effectiveFrom: a real date. activeFrom: the day it returns.
 const reportedAt='2026-12-28';
 const statusList={
  // Kabab Al Sham Aweer and Al Leekh Aweer: permanently closed, date unknown.
  'talabat:781834':{status:'CLOSED',reportedAt},
  'keeta:1644314388':{status:'CLOSED',reportedAt},
  'deliveroo:778123':{status:'CLOSED',reportedAt},
  'talabat:795639':{status:'CLOSED',reportedAt},
  // FRB Shawarma Al Wasl.
  'keeta:1644330728':{status:'NEVER_LIVE',reportedAt},
  // FRB Shawarma Aweer moved to Fujairah; Keeta 1644329430 moved with it and stays active.
  'talabat:797212':{status:'MOVED',reportedAt,effectiveFrom:'2026-11-01'}
 };
 const operating=(platform,id,on=today())=>{const entry=statusList[sourceKey(platform,id)];return !entry||entry.effectiveFrom&&on<entry.effectiveFrom||entry.activeFrom&&on>=entry.activeFrom?null:entry.status;};
 const statusLabel=status=>({CLOSED:'Closed',NEVER_LIVE:'Never live',MOVED:'Moved'})[status]??'';
 // Words for period views: the status now, never a claim about the dates on screen.
 const endedText=(platform,id)=>{const status=operating(platform,id);if(!status)return '';const from=statusList[sourceKey(platform,id)].effectiveFrom;return status==='CLOSED'?(from?'Closed '+from:'Closed now, date unknown'):status==='MOVED'?'Moved '+(from??'(date unknown)'):statusLabel(status);};
 globalThis.BranchLabels={brand,branch,full,store,group,source,relocated:(platform,id)=>Boolean(relocated(platform,id)),relocationNote,today,operating,statusLabel,endedText,statusList};
})();
