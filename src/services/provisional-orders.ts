/**
 * Saved order values that are shown as observed but are not final. Judged from when the value was read, never from
 * how long ago that was. It labels evidence only: alerts, baselines, Growth figures and ranking do not read it.
 */
const DAY=86400000,KEETA_FINAL_HOUR=7*3600000;
export function provisionalOrderDay(platform:string,date:string,observedAt:unknown):boolean{
 // Deliveroo daily values have no verified finality rule yet.
 if(platform==='deliveroo')return true;
 if(platform!=='keeta')return false;
 const observed=typeof observedAt==='string'?Date.parse(observedAt):NaN;
 return !(observed>=Date.parse(date+'T00:00:00+04:00')+DAY+KEETA_FINAL_HOUR);
}
