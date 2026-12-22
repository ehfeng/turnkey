import {addDialogShortcut,keyHint,learnShortcut,matchesPlainKey,shortcutHelp,shortcutKeys} from './keyboard-hints.mjs';

const statuses = ['Idea','Shortlist','Chosen'];
const roles = ['current_photo','inspiration','model_render','generated_concept'];
const svgNS = 'http://www.w3.org/2000/svg';
const safeUrl = (value, base) => {
  if (!value) return null;
  try { const url=new URL(value,base); return ['http:','https:'].includes(url.protocol) ? url.href : null; }
  catch { return null; }
};

export function attachFloorPlanMapper({container,fileInput,regionsInput,report}) {
  const doc=container.ownerDocument;
  const draw=doc.createElement('div');
  Object.assign(draw.style,{position:'relative',width:'100%',maxWidth:'36rem'});
  const fields=doc.createElement('div');
  function input(label) {
    const field=doc.createElement('input');
    field.setAttribute('aria-label',label);field.placeholder=label;fields.append(field);
    return field;
  }
  const roomName=input('Mapped room name'), roomId=input('Mapped room ID');
  const overlay=doc.createElementNS(svgNS,'svg');
  Object.assign(overlay.style,{position:'absolute',inset:'0',width:'100%',height:'100%',cursor:'crosshair'});
  overlay.setAttribute('viewBox','0 0 1 1');overlay.setAttribute('preserveAspectRatio','none');
  overlay.setAttribute('aria-label','Mark each room corner on the floor plan');
  const outline=doc.createElementNS(svgNS,'polygon');
  outline.setAttribute('fill','var(--terracotta, #B34420)');outline.setAttribute('fill-opacity','.25');
  outline.setAttribute('stroke','var(--terracotta, #B34420)');
  outline.setAttribute('stroke-width','2');outline.setAttribute('vector-effect','non-scaling-stroke');overlay.append(outline);
  let points=[], selection=0;
  const renderPoints=()=>outline.setAttribute('points',points.map(p=>p.join(',')).join(' '));
  overlay.addEventListener('click',event=>{
    const box=overlay.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const clamp=v=>Math.min(1,Math.max(0,v));
    points.push([clamp((event.clientX-box.left)/box.width),clamp((event.clientY-box.top)/box.height)]);renderPoints();
  });
  function showImage(url) {
    selection++;draw.replaceChildren();points=[];renderPoints();
    if (!url) return;
    const image=doc.createElement('img');image.alt='Floor plan for room mapping';image.src=url;
    Object.assign(image.style,{display:'block',width:'100%',height:'auto'});
    draw.append(image,overlay);
  }
  fileInput.addEventListener('change',()=>{
    showImage(null);
    const file=fileInput.files[0], token=selection;
    if (!file) return;
    if (file.type && file.type!=='image/png') {report('Floor plans require a PNG.');return;}
    const reader=new FileReader();
    reader.addEventListener('load',()=>{if(token===selection)showImage(reader.result);});
    reader.readAsDataURL(file);
  });
  function button(label,fn) {
    const node=doc.createElement('button');node.type='button';node.textContent=label;
    node.addEventListener('click',()=>{try {fn();} catch(error) {report(error.message);}});fields.append(node);
  }
  button('Undo corner',()=>{points.pop();renderPoints();});
  button('Add or update mapped room',()=>{
    if (points.length<3 || !roomName.value.trim() || !roomId.value.trim()) throw new Error('Name the room, supply its stable ID and mark at least three corners.');
    const mapped=JSON.parse(regionsInput.value || '[]');
    if (!Array.isArray(mapped)) throw new Error('Room regions must be a JSON array.');
    const entry={id:roomId.value.trim(),name:roomName.value.trim(),polygon:points};
    const index=mapped.findIndex(r=>r?.id===entry.id);
    if(index<0)mapped.push(entry);else mapped[index]=entry;
    regionsInput.value=JSON.stringify(mapped,null,2);regionsInput.dispatchEvent(new Event('input',{bubbles:true}));
    points=[];renderPoints();report('Mapped '+entry.name+'.');
  });
  container.append(draw,fields);
  return {showImage};
}

export function mountProjectBoards({container, projectId, getRevision, getBranch, getRoomId, canEdit,
  onChange, onRoom, resolveAssetUrl, editorId, fetch:fetcher=globalThis.fetch, storage=globalThis.sessionStorage}) {
  const doc=container.ownerDocument;
  const root='/api/projects/'+encodeURIComponent(projectId);
  let key, drafts={}, pending=null, busy=false, selectedRoom, chosen=new Set(), shown=48, filter='', query='', dragged, disposed=false;
  const draftKey=()=>editorId && getBranch() && canEdit() ? 'turnkey:board-edits:'+JSON.stringify([projectId,getBranch(),editorId]) : null;
  function read(name,fallback) { try { return key ? JSON.parse(storage?.getItem(key+name)) ?? fallback : fallback; } catch { return fallback; } }
  function persist(name,value,scope=key) { try { if(scope) storage?.setItem(scope+name,JSON.stringify(value)); } catch { /* Storage may be disabled. */ } }
  let notice='', renderedKey, openImage;
  const el=(tag,text,attrs={})=>{
    const node=doc.createElement(tag);
    if (text!=null) node.textContent=text;
    for (const [name,value] of Object.entries(attrs)) {
      if (name in node) node[name]=value;
      else node.setAttribute(name,value);
    }
    return node;
  };
  const panel=el('section',null,{className:'turnkey-room-board'}), main=el('div'), feedback=el('p','',{role:'status'});
  const style=el('style',`
.turnkey-room-board { display:grid; gap:.5rem; min-width:0 }
.turnkey-room-board .pin-grid { display:grid; grid-template-columns:repeat(auto-fill,minmax(min(100%,12rem),1fr)); gap:1rem }
.turnkey-room-board .pin-grid article { border:1px solid var(--linen, #D6CCBC); padding:.65rem; min-width:0; overflow-wrap:anywhere }
.turnkey-room-board .pin-grid article img { width:100%; height:auto; max-height:13rem; object-fit:contain }
.turnkey-room-board .pin-tools { display:flex; flex-wrap:wrap; align-items:center; gap:.4rem; margin:.4rem 0 }
.turnkey-room-board .board-plan { position:relative; max-width:36rem; width:100%; overflow:hidden }
.turnkey-room-board .board-plan > .tk-key-hint { position:absolute; bottom:.5rem; left:.5rem; background:var(--parchment, #F3EDE1); color:var(--espresso, #231F1B); padding:.3rem .5rem; border-radius:.3rem }
.turnkey-room-board .board-plan:not(:has(polygon:focus-visible)) > .tk-key-hint { display:none }
.turnkey-room-board .board-plan img, .turnkey-room-board .board-plan svg { display:block; width:100%; height:100%; position:absolute; inset:0 }
.turnkey-room-board polygon { fill:var(--slate, #5C554C); fill-opacity:.12; stroke:var(--slate, #5C554C); stroke-width:2; vector-effect:non-scaling-stroke; cursor:pointer }
.turnkey-room-board .current-region { fill:var(--terracotta, #B34420); stroke:var(--terracotta, #B34420); fill-opacity:.35 }
.turnkey-room-board dialog { max-width:90vw; max-height:90vh; overflow:auto }
.turnkey-room-board dialog img { display:block; max-width:100%; max-height:68vh; object-fit:contain }
.turnkey-room-board details { margin:.45rem 0 } .turnkey-room-board label { display:inline-flex; align-items:center; gap:.3rem }
`);
  panel.append(style,feedback,main); container.append(panel);
  const button=(label,fn,disabled=false)=>{
    const node=el('button',label,{type:'button',disabled});
    node.addEventListener('click',()=>run(fn)); return node;
  };
  function report(message) { notice=message; feedback.textContent=message; }
  async function run(fn) { try { await fn(); } catch (error) { report(error.message); } }
  function select(label,values,value) {
    const field=el('select',null,{'aria-label':label});
    for (const [id,text] of values) field.append(el('option',text,{value:id,selected:id===value}));
    return field;
  }
  function textField(label,formKey,multiline=false,initial='') {
    const node=el(multiline?'textarea':'input',null,{value:drafts[formKey]??initial,placeholder:label,'aria-label':label});
    node.addEventListener('input',()=>{drafts[formKey]=node.value;persist(':drafts',drafts);});
    return node;
  }
  function currentRoom() { return selectedRoom ?? getRoomId?.() ?? 'inbox'; }
  function showRoom(id) {
    selectedRoom=id; chosen.clear(); query=''; filter=''; shown=48;
    onRoom?.(id); refresh(true);
  }
  function context() {
    const revision=getRevision();
    return {branch:getBranch(),baseRevisionId:revision?.id,roomId:currentRoom()};
  }
  function writable() {
    return !busy && !pending && canEdit() && !!getBranch() && getRevision()?.completeness==='complete';
  }
  async function request(path,init) {
    const headers=new Headers(init?.headers);
    if(editorId && init?.method==='POST')headers.set('X-Turnkey-Editor',encodeURIComponent(editorId));
    const response=await fetcher(root+path,{credentials:'same-origin',...init,headers});
    const data=await response.json();
    if (!response.ok) {
      const error=new Error(data.error?.message??data.error??'The project request failed.');
      error.status=response.status; throw error;
    }
    return data;
  }
  async function upload(file) {
    return request('/assets',{method:'POST',body:file,headers:{'Content-Type':file.type||'application/octet-stream'}});
  }
  async function submit(entry) {
    if (busy) return;
    if (!canEdit() || !getBranch() || entry.body.branch!==getBranch() || getRevision()?.completeness!=='complete') throw new Error('Open the editable branch where this request was created.');
    const originalKey=key, originalDrafts=drafts;
    busy=true; pending=entry; persist(':pending',entry); report('Saving…'); refresh(true);
    try {
      const receipt=await request('/tools/'+encodeURIComponent(entry.name),{method:'POST',
        headers:{'Content-Type':'application/json'},body:JSON.stringify(entry.body)});
      persist(':pending',null,originalKey);if(key===originalKey)pending=null;
      const invalid=receipt.results?.filter(r=>r.status==='invalid')??[];
      if (!invalid.length) {
        if (entry.name==='save_pins') {
          const prefix=entry.body.branch+':'+entry.body.roomId+':new:';
          for (const field of Object.keys(originalDrafts)) if (field.startsWith(prefix)) delete originalDrafts[field];
        } else if (entry.name==='edit_pin_notes') {
          const field=entry.body.branch+':note:'+entry.body.pinId;
          delete originalDrafts[field];delete originalDrafts[field+':base'];
        }
        persist(':drafts',originalDrafts,originalKey);
      }
      report(invalid.length ? invalid.map(r=>r.error).join(' ') : 'Saved');
      if (entry.body.branch===getBranch()) await onChange?.(receipt);
      return receipt;
    } finally { busy=false; refresh(true); }
  }
  function save(name,args,target=context()) {
    if (!writable()) throw new Error('Open an editable branch and finish any pending save.');
    if (target.branch!==getBranch() || target.roomId!==currentRoom()) throw new Error('Return to the original room and branch to save this edit.');
    return submit({name,body:{branch:target.branch,baseRevisionId:target.baseRevisionId,operationId:crypto.randomUUID(),...args}});
  }
  const urlFor=(asset)=>asset&&safeUrl(resolveAssetUrl ? resolveAssetUrl(asset) : root+'/assets/'+asset.sha256, doc.baseURI);
  function presence(pinId) { panel.dispatchEvent(new CustomEvent('turnkey:pin-view',{bubbles:true,detail:{pinId}})); }
  function byline(pin) {
    const actor=typeof pin.savedBy==='string'?pin.savedBy:pin.savedBy?.name??pin.savedBy?.id??pin.savedBy?.subject;
    return [actor&&'Saved by '+actor,pin.assistant,pin.createdAt].filter(Boolean).join(' · ');
  }
  function detail(pin,image,source) {
    openImage?.close();
    const dialog=el('dialog',null,{'aria-label':pin.title});
    dialog.append(el('h3',pin.title));
    if (image) dialog.append(el('img',null,{src:image,alt:pin.title,referrerPolicy:'no-referrer'}));
    for (const text of [byline(pin),pin.notes,pin.rationale,pin.dateChecked&&'Checked '+pin.dateChecked]) if (text) dialog.append(el('p',text));
    if (source) dialog.append(el('a','Original page',{href:source,target:'_blank',rel:'noopener noreferrer'}));
    const close=button('Close',()=>dialog.close());
    addDialogShortcut(dialog,close,'boards.image-close');
    dialog.append(close);
    dialog.addEventListener('close',()=>{if(openImage===dialog){openImage=null;presence(null);}dialog.remove();},{once:true});
    panel.append(dialog);openImage=dialog;dialog.showModal();presence(pin.id);
  }
  function drawPlans(plans,assets) {
    for (const plan of plans) {
      const url=urlFor(assets.get(plan.assetId)); if(!url)continue;
      const wrap=el('div',null,{className:'board-plan'});wrap.style.aspectRatio=plan.width+' / '+plan.height;
      wrap.append(el('img',null,{src:url,alt:plan.name??'Floor plan'}));
      const svg=doc.createElementNS(svgNS,'svg');svg.setAttribute('viewBox','0 0 1 1');svg.setAttribute('preserveAspectRatio','none');
      for (const room of plan.rooms) {
        const polygon=doc.createElementNS(svgNS,'polygon');
        polygon.setAttribute('points',room.polygon.map(point=>point.join(',')).join(' '));
        polygon.setAttribute('tabindex','0');polygon.setAttribute('role','button');polygon.setAttribute('aria-label',room.name);
        polygon.setAttribute('aria-keyshortcuts',shortcutKeys('boards.open-room'));
        polygon.classList.toggle('current-region',room.id===currentRoom());
        polygon.addEventListener('click',()=>showRoom(room.id));
        polygon.addEventListener('keydown',event=>{
          if(!matchesPlainKey(event,'Enter') && !matchesPlainKey(event,' '))return;
          event.preventDefault();
          learnShortcut('boards.open-room');
          showRoom(room.id);
        });
        shortcutHelp(polygon,['boards.open-room']);
        svg.append(polygon);
      }
      wrap.append(svg,keyHint('boards.open-room'));main.append(wrap);
    }
  }
  function addForm(roomId) {
    const form=el('details');form.append(el('summary','Add reference'));
    const prefix=getBranch()+':'+roomId+':new:';
    const title=textField('Title',prefix+'title'),source=textField('Source URL',prefix+'url'),notes=textField('Notes',prefix+'notes',true);
    const role=select('Image role',roles.map(r=>[r,r.replaceAll('_',' ')]),'inspiration');
    const prompt=textField('Generation prompt',prefix+'prompt',true);
    const inputImages=select('Input image references',(getRevision().state.boards?.pins??[]).map(p=>[p.id,p.title]),'');inputImages.multiple=true;
    const generation=el('div');generation.append(prompt,inputImages);generation.hidden=true;
    role.addEventListener('change',()=>{generation.hidden=role.value!=='generated_concept';});
    const file=el('input',null,{type:'file',accept:'image/png,image/jpeg,image/webp','aria-label':'Reference image'});
    form.append(title,source,notes,role,generation,file,button('Save reference',async()=>{
      const target=context(),item={title:title.value.trim(),role:role.value,notes:notes.value};
      if (!item.title) throw new Error('Enter a reference title.');
      if (source.value) {
        if (!safeUrl(source.value)) throw new Error('Use an HTTP or HTTPS source URL.');
        item.sourceUrl=source.value;
      }
      if (item.role==='model_render') item.projectRevisionId=target.baseRevisionId;
      if (item.role==='generated_concept') {item.prompt=prompt.value.trim();item.inputImageIds=[...inputImages.selectedOptions].map(o=>o.value);}
      if (!file.files[0] && !item.sourceUrl) throw new Error('Supply an image or product link.');
      if (file.files[0]) item.assetId=(await upload(file.files[0])).id;
      await save('save_pins',{roomId,items:[item]},target);
    }));main.append(form);
  }
  function mappingForm(boards) {
    const form=el('details');form.append(el('summary','Edit floor plan'));
    const plans=boards.floorPlans??[];
    const id=el('input',null,{'aria-label':'Floor plan ID',placeholder:'Stable floor plan ID',value:plans[0]?.id??''});
    const regions=textField('Room regions JSON',getBranch()+':regions',true,JSON.stringify(plans[0]?.rooms??[],null,2));
    const file=el('input',null,{type:'file',accept:'image/png','aria-label':'PNG floor plan'});
    const mapperContainer=el('div');
    const mapper=attachFloorPlanMapper({container:mapperContainer,fileInput:file,regionsInput:regions,report});
    form.append(id,regions,file,button('Load saved regions',()=>{
      const plan=plans.find(p=>p.id===id.value);if(!plan)throw new Error('Enter a saved floor plan ID.');
      regions.value=JSON.stringify(plan.rooms,null,2);regions.dispatchEvent(new Event('input'));
      mapper.showImage(urlFor(boards.assets?.find(a=>a.id===plan.assetId)));
    }),mapperContainer,button('Save mapping',async()=>{
      const target=context(),rooms=JSON.parse(regions.value),planId=id.value.trim();
      if (!planId || !Array.isArray(rooms)||!rooms.length) throw new Error('Supply a stable floor plan ID and map at least one room.');
      const assetId=file.files[0]?(await upload(file.files[0])).id:plans.find(p=>p.id===planId)?.assetId;
      if(!assetId) throw new Error('Choose a PNG floor plan.');
      await save('set_floor_plan',{floorPlan:{id:planId,assetId,rooms}},target);
    }));main.append(form);
  }
  function pinCard(row,assets,top) {
    const {pin,membership}=row,roomId=currentRoom();
    const card=el('article',null,{'data-pin-id':pin.id});
    const source=safeUrl(pin.sourceUrl), image=urlFor(assets.get(pin.assetId))??safeUrl(pin.imageUrl);
    if(image)card.append(el('img',null,{src:image,alt:pin.title,draggable:false,loading:'lazy',referrerPolicy:'no-referrer'}));
    card.append(el('h4',pin.title),el('p',pin.role?.replaceAll('_',' ')??'Reference'));
    card.append(source?el('a',new URL(source).hostname,{href:source,target:'_blank',rel:'noopener noreferrer'}):el('p','Source page unavailable'));
    if(pin.notes)card.append(el('p',pin.notes));
    if(byline(pin))card.append(el('p',byline(pin)));
    if(pin.price!=null)card.append(el('p',[pin.price,pin.currency].filter(v=>v!=null).join(' ')));
    for(const dim of Array.isArray(pin.dimensions)?pin.dimensions:[]) if(dim?.name&&dim?.unit)card.append(el('p',dim.name+': '+dim.value+' '+dim.unit));
    card.append(button(image?'Open full image':'Open details',()=>detail(pin,image,source)));
    if(!writable()) { if(membership)card.append(el('p',membership.status));return card; }
    const check=el('input',null,{type:'checkbox',checked:chosen.has(pin.id),'aria-label':'Select '+pin.title});
    check.addEventListener('change',()=>{if(check.checked)chosen.add(pin.id);else chosen.delete(pin.id);});
    card.prepend(check);
    if(membership) {
      const status=select('Status for '+pin.title,statuses.map(s=>[s,s]),membership.status);
      status.addEventListener('change',()=>run(()=>save('set_pin_status',{roomId,pinId:pin.id,status:status.value})));
      card.append(status,button('Move to top',()=>save('reorder_pin',{roomId,pinId:pin.id,beforePinId:top}),top===pin.id));
      card.draggable=true;
      card.addEventListener('dragstart',event=>{dragged={id:pin.id,target:context()};event.dataTransfer.setData('text/plain',pin.id);});
      card.addEventListener('dragend',()=>{dragged=null;});
      card.addEventListener('dragover',event=>{if(dragged)event.preventDefault();});
      card.addEventListener('drop',event=>{event.preventDefault();const item=dragged;dragged=null;if(item&&item.id!==pin.id)run(()=>save('reorder_pin',{roomId,pinId:item.id,beforePinId:pin.id},item.target));});
    }
    if(!pin.assetId) {
      const file=el('input',null,{type:'file',accept:'image/*','aria-label':'Exact photo for '+pin.title});
      card.append(file,button('Attach exact photo',async()=>{if(!file.files[0])throw new Error('Choose an image.');const target=context();const asset=await upload(file.files[0]);await save('attach_pin_image',{pinId:pin.id,roomId,assetId:asset.id},target);}));
    }
    const edit=el('details');edit.append(el('summary','Edit notes'));
    const noteKey=getBranch()+':note:'+pin.id, noteBase=noteKey+':base';
    const note=textField('Notes for '+pin.title,noteKey,true,pin.notes??'');
    note.addEventListener('input',()=>{drafts[noteBase]??={revisionId:getRevision().id,notes:pin.notes??''};persist(':drafts',drafts);});
    const conflicting=drafts[noteBase] && drafts[noteBase].notes!==(pin.notes??'');
    if(conflicting)edit.append(el('p','The saved note changed. Compare it with your draft before replacing it.'));
    edit.append(note,button(conflicting?'Replace saved note':'Save notes',async()=>{
      const target=context();if (!conflicting && drafts[noteBase])target.baseRevisionId=drafts[noteBase].revisionId;
      await save('edit_pin_notes',{roomId,pinId:pin.id,notes:note.value},target);
    }));card.append(edit);return card;
  }
  let lastHostRoom;
  function refresh(force=false) {
    if(disposed)return;
    const nextScope=draftKey();
    if(nextScope!==key){key=nextScope;drafts=read(':drafts',{});pending=read(':pending',null);notice='';}
    const hostRoom=getRoomId?.();if(hostRoom!==lastHostRoom){selectedRoom=hostRoom;chosen.clear();shown=48;lastHostRoom=hostRoom;}
    const rev=getRevision(), roomId=currentRoom(), branch=getBranch();
    const nextKey=JSON.stringify([rev?.id,roomId,branch,canEdit(),busy,pending?.body.operationId]);
    if(!force && nextKey===renderedKey)return;
    renderedKey=nextKey;panel.dataset.roomBoard=roomId;main.replaceChildren();feedback.textContent=notice;
    if(pending && !busy && canEdit() && branch && pending.body.branch===branch)main.append(el('p','This edit is pending on '+pending.body.branch+'.'),
      button('Retry pending edit',()=>submit(pending)),button('Discard pending request',()=>{pending=null;persist(':pending',null);report('');refresh(true);}));
    const boards=rev?.state?.boards;if(!boards)return;
    const pins=boards.pins??[], memberships=boards.memberships??[];
    const rooms=new Map([['inbox','Inbox']]);
    for(const plan of boards.floorPlans??[])for(const room of plan.rooms)rooms.set(room.id,room.name);
    for(const id of Object.keys(rev.state.context?.rooms??{}))if(!rooms.has(id))rooms.set(id,id);
    for(const m of memberships)if(!rooms.has(m.roomId))rooms.set(m.roomId,m.roomId);
    if(!rooms.has(roomId))rooms.set(roomId,roomId);
    const picker=select('Room board',[...rooms],roomId);picker.addEventListener('change',()=>showRoom(picker.value));
    const assets=new Map((boards.assets??[]).map(a=>[a.id,a]));
    drawPlans(boards.floorPlans??[],assets);
    const search=el('input',null,{type:'search',value:query,placeholder:'Search references','aria-label':'Search references'});
    search.addEventListener('change',()=>{query=search.value;shown=48;refresh(true);});
    const status=select('Filter pins by status',[['','All statuses'],...statuses.map(s=>[s,s])],filter);
    status.disabled=roomId==='inbox';status.addEventListener('change',()=>{filter=status.value;shown=48;refresh(true);});
    const toolbar=el('div',null,{className:'pin-tools'});toolbar.append(picker,search,status);main.append(toolbar);
    let all;
    if(roomId==='inbox'){const assigned=new Set(memberships.map(m=>m.pinId));all=pins.filter(p=>!assigned.has(p.id)).reverse().map(pin=>({pin}));}
    else{const byId=new Map(pins.map(p=>[p.id,p]));all=memberships.filter(m=>m.roomId===roomId).sort((a,b)=>a.rank-b.rank||a.pinId.localeCompare(b.pinId)).map(m=>({membership:m,pin:byId.get(m.pinId)})).filter(r=>r.pin);}
    const rows=all.filter(r=>(roomId==='inbox'||!filter||r.membership.status===filter) && [r.pin.title,r.pin.sourceUrl,r.pin.notes].some(s=>s?.toLowerCase().includes(query.toLowerCase())));
    const grid=el('div',null,{className:'pin-grid'});main.append(grid);
    for(const row of rows.slice(0,shown))grid.append(pinCard(row,assets,all[0]?.pin.id));
    if(rows.length>shown)main.append(button('Show more references',()=>{shown+=48;refresh(true);}));
    if(writable()){
      const destinations=[...rooms].filter(([id])=>id!==roomId);
      if(destinations.length){const dest=select('Destination for selected references',destinations,destinations[0][0]);
        const move=mode=>{if(!chosen.size)throw new Error('Select at least one reference.');return save('assign_board_pins',{roomId,destinationRoomId:dest.value,pinIds:[...chosen],mode}).then(()=>{chosen.clear();refresh(true);});};
        toolbar.append(dest,button('Move selected',()=>move('move')),button('Copy selected',()=>move('copy')));
      }
      addForm(roomId);mappingForm(boards);
    }
  }
  panel.addEventListener('turnkey:reveal-pin',event=>{
    if(!event.detail?.pinId)return;
    shown=getRevision()?.state?.boards?.pins?.length??48;query='';filter='';refresh(true);
  });
  const retryOnReconnect=()=>{
    if (!busy && pending && canEdit() && pending.body.branch===getBranch()) void run(()=>submit(pending));
  };
  doc.defaultView?.addEventListener('online',retryOnReconnect);
  refresh();
  return {panel,refresh,dispose(){disposed=true;doc.defaultView?.removeEventListener('online',retryOnReconnect);openImage?.close();panel.remove();}};
}
