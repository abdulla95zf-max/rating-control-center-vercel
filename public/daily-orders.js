(()=>{
 const panel=document.querySelector('#dailyOrders'),open=document.querySelector('#openOrders');
 const area=panel.querySelector('section'),title=panel.querySelector('h2');
 let seq=0;
 function clear(){seq++;area.replaceChildren();title.textContent='Daily orders'}
 document.addEventListener('rcc-auth-reset',()=>{open.hidden=true;panel.close();clear()});
 panel.addEventListener('close',()=>{if(!panel.open)clear()});
 panel.querySelector('button').onclick=()=>panel.close();
 async function load(){
  clear();
  const current=seq;
  area.textContent='Loading…';
  try{
   const res=await fetch('/api/dashboard/performance/latest?dataset=daily-orders',{cache:'no-store'});
   if(!res.ok)throw Error();
   const data=await res.json();
   if(current!==seq)return;
   title.textContent='Daily orders · '+data.date+' · Dubai';
   const table=document.createElement('table');
   // Brand sections stay in server order; the shared column sorter would reorder only the first one.
   table.dataset.sortBound='1';
   const head=table.createTHead().insertRow();
   for(const name of data.headers.slice(1)){
    const th=document.createElement('th');th.scope='col';th.textContent=name;head.append(th);
   }
   let body,brand,anyProvisional=false;
   for(const r of data.rows){
    if(!body||brand!==r.brand){
     brand=r.brand;
     body=table.createTBody();
     const heading=document.createElement('th');
     heading.scope='rowgroup';heading.colSpan=data.headers.length-1;
     heading.textContent=brand;body.insertRow().append(heading);
    }
    const row=body.insertRow();
    row.insertCell().textContent=r.branch;
    r.counts.forEach((v,i)=>{
     const cell=row.insertCell(),provisional=v!==null&&v!==undefined&&r.provisional?.[i]===true;
     cell.textContent=(v??'—')+(provisional?'*':'');
     if(provisional){cell.title='Provisional: not verified as final';anyProvisional=true;}
    });
   }
   const notes=[];
   if(data.failed?.length){const note=document.createElement('p');note.setAttribute('role','status');note.textContent='Read failed: '+data.failed.join(', ');notes.push(note);}
   if(anyProvisional){const note=document.createElement('p');note.setAttribute('role','status');note.textContent='* Provisional, not final: a saved observation that may still change (Keeta read before 07:00 Dubai the next day; all Deliveroo values). — means no value.';notes.push(note);}
   area.replaceChildren(...notes,table);
  }catch{
   if(current!==seq)return;
   const retry=document.createElement('button');retry.textContent='Retry';retry.onclick=load;
   area.replaceChildren('Orders unavailable. ',retry);
  }
 }
 open.onclick=()=>{panel.showModal();load()};
})();
