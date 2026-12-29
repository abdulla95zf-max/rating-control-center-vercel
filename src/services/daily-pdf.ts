import type {assemble} from './daily-orders.ts';

// All strings are hex encoded WinAnsi. Characters outside it print as '?' so one name cannot block the report.
export function dailyPdf(data:ReturnType<typeof assemble>){
 const objects=['<< /Type /Catalog /Pages 2 0 R >>','','<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>'];
 const pages=[];
 const groups=new Map<string,typeof data.rows>();
 for(const row of data.rows){
  if(!groups.has(row.brand))groups.set(row.brand,[]);
  groups.get(row.brand)!.push(row);
 }
 for(const [brand,branches] of groups){
 for(let start=0;start<branches.length;start+=34){
  const page=objects.length+1;
  pages.push(page+' 0 R');
  let content='0.04 0.26 0.21 rg 24 742 547 78 re f\n1 1 1 rg\n';
  function label(x:number,y:number,s:string,size:number){
   s=s.replace(/[\u2018\u2019]/g,"'").replace(/\u2013/g,'-').replace(/[^ -~\u00a0-\u00ff\u2014]/g,'?');
   content+='BT /F '+size+' Tf '+x+' '+y+' Td <'+Buffer.from(s.replaceAll('—','\x97'),'latin1').toString('hex')+'> Tj ET\n';
  }
  label(34,799,'Daily orders    /    '+data.date+'    /    Dubai',13);
  label(521,799,'P. '+pages.length,9);
  function line(y:number,fields:string[]){
   const positions=[34,276,325,371,413,469,522,568];
   fields.forEach((s,i)=>label(positions[i]!,y,s,Math.min(9,(positions[i+1]!-positions[i]!-3)/(0.56*Math.max(1,s.length)))));
  }
  label(34,775,brand,Math.min(13,520/Math.max(1,brand.length)));
  line(751,data.headers.slice(1));
  branches.slice(start,start+34).forEach((r,i)=>{
   const y=727-i*21;
   if(i%2===0)content+='0.94 0.97 0.95 rg 24 '+(y-6)+' 547 21 re f\n';
   content+='0.08 0.18 0.16 rg\n';
   line(y,[r.branch,...r.counts.map((n,c)=>String(n??'—')+(n!==null&&r.provisional[c]?'*':''))]);
  });
  label(34,27,'—  Unavailable'+(data.failed.length?'    /    Read failed: '+data.failed.join(', '):''),9);
  if(data.rows.some(r=>r.provisional.some(Boolean)))label(34,14,'*  Provisional, not final: Keeta read before 07:00 Dubai the next day; all Deliveroo values.',9);
  objects.push('<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F 3 0 R >> >> /Contents '+(page+1)+' 0 R >>',
   '<< /Length '+content.length+' >>\nstream\n'+content+'endstream');
 }
 }
 objects[1]='<< /Type /Pages /Count '+pages.length+' /Kids ['+pages.join(' ')+'] >>';
 let pdf='%PDF-1.4\n',xref='xref\n0 '+(objects.length+1)+'\n0000000000 65535 f \n';
 objects.forEach((o,i)=>{
  xref+=String(pdf.length).padStart(10,'0')+' 00000 n \n';
  pdf+=(i+1)+' 0 obj\n'+o+'\nendobj\n';
 });
 return Buffer.from(pdf+xref+'trailer\n<< /Size '+(objects.length+1)+' /Root 1 0 R >>\nstartxref\n'+pdf.length+'\n%%EOF\n');
}
