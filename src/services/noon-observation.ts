/** When a saved Noon snapshot was observed, relative to a period end in Dubai.
 * Depends only on the saved timestamp and date, so it never changes as time passes.
 * AFTER_PERIOD_END is a time condition only; it does not establish that the source is final. */
export type NoonObservation='AFTER_PERIOD_END'|'BEFORE_PERIOD_END'|'UNKNOWN';
export function noonObservation(observedAt:unknown,endDate:unknown):NoonObservation{
 if(typeof endDate!=='string'||!/^\d{4}-\d\d-\d\d$/.test(endDate)||typeof observedAt!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d{1,3})?Z$/.test(observedAt))return 'UNKNOWN';
 const at=Date.parse(observedAt),end=Date.parse(endDate);
 // Round-trips reject impossible calendar values such as February 30.
 if(!Number.isFinite(at)||new Date(at).toISOString().slice(0,19)!==observedAt.slice(0,19)||!Number.isFinite(end)||new Date(end).toISOString().slice(0,10)!==endDate)return 'UNKNOWN';
 // Asia/Dubai is UTC+4 without daylight saving.
 return new Date(at+4*3600000).toISOString().slice(0,10)>endDate?'AFTER_PERIOD_END':'BEFORE_PERIOD_END';
}
const reasons={AFTER_PERIOD_END:null,BEFORE_PERIOD_END:'OBSERVED_BEFORE_PERIOD_END',UNKNOWN:'OBSERVATION_TIME_UNKNOWN'} as const;
export const noonObservationReason=(observedAt:unknown,endDate:unknown)=>reasons[noonObservation(observedAt,endDate)];
/** A comparison needs both of its sides observed after their own period ended. */
export const noonComparisonReason=(observedAt:unknown,period:{endDate:unknown;comparisonEndDate:unknown})=>noonObservationReason(observedAt,period.endDate)??noonObservationReason(observedAt,period.comparisonEndDate);
/** Copy of a dashboard without any source comparison block or series (every `*Previous` field). */
export function withoutNoonPrevious(value:any):any{
 if(Array.isArray(value))return value.map(withoutNoonPrevious);
 if(!value||typeof value!=='object')return value;
 return Object.fromEntries(Object.entries(value).filter(([key])=>!key.endsWith('Previous')).map(([key,item])=>[key,withoutNoonPrevious(item)]));
}
