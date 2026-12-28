// Turns the compact synthetic fixture into full payloads that RCC's validateNoonPerformance accepts.
import fs from 'node:fs';
const addDays=(d,n)=>new Date(Date.parse(d+'T00:00:00Z')+n*864e5).toISOString().slice(0,10),datesOf=(a,b)=>{const l=[];for(let d=a;d<=b;d=addDays(d,1))l.push(d);return l;};
export const fixture=JSON.parse(fs.readFileSync(new URL('./fixture.json',import.meta.url),'utf8'));
export const roster=fixture.roster;
const names={R2813694825370398006896956A:'Kabab Fareej',R9408821663380305655608737A:'FRB Kabab'};
/** Synthetic truth: outlets 20 and 21 never sell; the others follow a fixed pattern that has real zeros too. */
export const truth=(i,day)=>{const n=Date.parse(day+'T00:00:00Z')/864e5,o=i>=20?0:(i*7+n*3)%5;return [o,o*(50+i)];};
export function payload(s){
 const cells=roster.map((_,i)=>datesOf(s.from,s.to).flatMap(day=>{let [o,r]=truth(i,day),n=1;for(const p of s.patch??[]){if(p.day&&p.day!==day||p.outlets&&!p.outlets.includes(i))continue;if('orders'in p)o=p.orders;if('revenue'in p)r=p.revenue;if('revenueFactor'in p)r=Math.round(r*p.revenueFactor*100)/100;if(p.zero)o=r=0;if(p.drop)n=0;if(p.duplicate)n=2;}return Array.from({length:n},()=>({day,ordersCount:o,revenue:r}));}));
 const len=datesOf(s.from,s.to).length,cs=addDays(s.from,-len),ce=addDays(s.from,-1),sum=(l,k)=>Math.round(l.reduce((t,c)=>t+c[k],0)*100)/100;
 const dash=l=>{const o=sum(l,'ordersCount'),r=sum(l,'revenue');return {startDate:s.from,endDate:s.to,comparisonStartDate:cs,comparisonEndDate:ce,salesInsights:{mainInsights:{ordersCount:o,revenue:r,AOV:o?r/o:0},mainInsightsPrevious:{ordersCount:1,revenue:10,AOV:10},charts:l,chartsPrevious:[]},customerInsights:{customerBaseInsights:{newCustomersOrdersCount:0,returningCustomersOrdersCount:o}},operationInsights:{mainInsights:{totalOrders:o}}};};
 const reports=roster.map(([restaurantId,outletCode],i)=>({brand:names[restaurantId],restaurantId,scope:'STORE',outletCode,branchName:'Synthetic '+i,dashboard:dash(cells[i]),items:[]}));
 for(const id of new Set(roster.map(r=>r[0]))){const l=datesOf(s.from,s.to).map(day=>{const c=cells.flatMap((x,i)=>roster[i][0]===id?x.filter(p=>p.day===day):[]);return {day,ordersCount:sum(c,'ordersCount'),revenue:sum(c,'revenue')};});reports.push({brand:names[id],restaurantId:id,scope:'BRAND',outletCode:null,branchName:null,dashboard:dash(l),items:[]});}
 if(s.breakScope)reports[0].outletCode='NOTAPPROVED';
 return {version:1,observedAt:s.observedAt,period:{startDate:s.from,endDate:s.to},reports};
}
export const row=(s,n)=>({id:`00000000-0000-4000-8000-${String(n+1).padStart(12,'0')}`,observed_at:s.columnObservedAt??s.observedAt,created_at:s.columnObservedAt??s.observedAt,period_from:s.from,period_to:s.to,payload:payload(s)});
