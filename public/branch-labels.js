/* Display names only. Persisted branch IDs, scope keys and source names stay stable. */
(() => {
 const brand=value=>String(value??'').replace(/^Marwareed$/i,'Morwarid');
 // Owner-approved 2026-12-26 for these two Talabat stores only. Matched by platform and source store ID, never by name.
 const approvedStores={'1125665':{brand:'Kabab Al Sham',branch:'Fujairah'},'1125666':{brand:'FRB Shawarma',branch:'Fujairah'}};
 const approved=(platform,id)=>{const key=String(id??'').replace(/^TB_AE;/,'');return platform==='talabat'&&Object.hasOwn(approvedStores,key)?approvedStores[key]:null;};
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
 // For views that show saved names: changes only the approved stores and the approved short name of Kabab Mahaleey.
 const source=(value,platform,id,period)=>{const text=String(value??'').replace(/^\s*Kabab\s+Mahaleey\s+Restaurant\b/i,'Kabab Mahaleey'),name=store(platform,id,period);return name?(approved(platform,id)??relocated(platform,id)).brand+(/[—–]/.test(text)?' — ':', ')+name:text;};
 const branch=(value,brandName='')=>{
  const original=String(value??'').trim(),key=original.toLowerCase().replace(/\bsubrub\b/g,'suburb').replace(/\bindsutrial\b/g,'industrial').replace(/[^a-z0-9]+/g,' ').trim();
  // Source-specific Shawarma names; display aliases never change persisted access keys.
  if(/^FRB\s+Shawarma$/i.test(String(brandName).trim())){
   if(key==='ajman al hamidiya')return 'Ajman';
   if(['qusais kitchen','al qusais industrial area 1'].includes(key))return 'Al Qusais Industrial Area 1';
  }
  // This Taazaa Mumbai branch moved from Qusais to Nahda; its source name remains historical.
  if(/^Taazaa\s+Mumbai$/i.test(String(brandName).trim())&&key==='al qusais industrial area 1')return 'Al Nahda';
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
 globalThis.BranchLabels={brand,branch,full,store,source,relocated:(platform,id)=>Boolean(relocated(platform,id)),relocationNote,today};
})();
