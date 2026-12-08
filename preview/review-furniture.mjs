import {footprint,levelToRoom} from './review-geometry.mjs';
import {poseOnSurface} from './surface-placement.mjs';
import {createReviewImport} from './review-import.mjs';

function button(label, fn) {
  const b=document.createElement('button');b.type='button';b.textContent=label;b.onclick=fn;return b;
}
function labelled(label, control) {
  const wrap=document.createElement('label');wrap.append(label,control);return wrap;
}
const copy=value=>structuredClone(value);

export function mountReviewFurniture({host,tools,stage,state,revisionId,branch,service,getParams,navigate,onDraft}) {
  const panel=document.createElement('section');panel.className='review-layout';panel.hidden=true;host.append(panel);
  const status=document.createElement('output');status.setAttribute('aria-live','polite');
  const items=document.createElement('select'),catalog=document.createElement('select'),alternative=document.createElement('input');
  const sharing=document.createElement('input');sharing.type='checkbox';
  let base, edits=[], imports=[], steps=[], pending, ghost, reviewed, op, busy=false, importing=false;
  let incoming, followed, dismissed, applyingRemote=false, disposed=false;
  const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
  const isPrefix=(prefix,full)=>prefix.length<=full.length && prefix.every((e,i)=>same(e,full[i]));
  const decisions=document.createElement('div');decisions.hidden=true;
  const preserve=button('Keep my draft',()=>{dismissed=incoming?.edits;incoming=null;decisions.hidden=true;status.textContent='Kept your local draft.';});
  const accept=button('Use shared draft',()=>run(async()=>{if(incoming)await applyIncoming(incoming);}));
  decisions.append(document.createTextNode('Your local layout and the shared layout have different edits. '),preserve,accept);
  const key='turnkey:layout:'+JSON.stringify([service.editorId,branch,revisionId]);
  const room=()=>state.model.rooms.find(r=>'room/'+r.id===getParams().get('scope'));
  function remember(){
    try {if(edits.length||imports.length)sessionStorage.setItem(key,JSON.stringify({edits,imports,steps,op,reviewed,alternative:alternative.value}));
      else sessionStorage.removeItem(key);} catch {status.textContent='This draft exceeds browser storage. Keep this tab open.';}
  }
  function invalidate(){reviewed=null;op=undefined;save.disabled=true;remember();}
  async function run(fn){
    if(busy||applyingRemote)return;
    busy=true;panel.setAttribute('aria-busy','true');
    try{await fn();}catch(e){status.textContent=e.message;}finally{busy=false;panel.removeAttribute('aria-busy');void considerIncoming();}
  }
  function pick(input, rows) {
    const selected=input.value;input.replaceChildren(...rows.map(([id,label])=>new Option(label,id)));
    if(rows.some(([id])=>id===selected))input.value=selected;
  }
  function refresh(){
    cancel();
    if(!base)return;
    pick(catalog,state.catalog.assets.map(a=>[a.id,a.name||a.label||a.id]));
    pick(items,state.design.instances.filter(i=>i.roomId===room()?.id).map(i=>[i.id,i.name||state.catalog.assets.find(a=>a.id===i.assetRevision)?.name||i.id]));
    save.disabled=!reviewed;
  }
  function rebuild() {
    const instances=base.design.instances.map(copy);
    for(const e of edits) {
      if(e.type==='place_furniture')instances.push(copy(e.instance));
      else {
        const index=instances.findIndex(i=>i.id===e.id);
        if(index<0)throw Error('A placement in this draft is missing from its base revision.');
        if(e.type==='remove_furniture')instances.splice(index,1);else Object.assign(instances[index],copy(e.pose));
      }
    }
    state.design={...base.design,instances};
    state.catalog={...base.catalog,assets:[...base.catalog.assets,...imports.map(i=>i.asset)]};
  }
  async function redraw(){
    rebuild();const params=getParams();await stage.update(state,room()?.id??null);
    await navigate(params);refresh();
  }
  async function open(){
    if(!base){
      const loaded=await service.load(revisionId);
      if(!Array.isArray(loaded?.catalog?.assets)||!Array.isArray(loaded?.design?.instances))throw Error('The pinned furniture catalog is unavailable.');
      base=loaded;
      const stored=JSON.parse(sessionStorage.getItem(key)||'null');
      if(stored){({edits,imports,op,reviewed}=stored);alternative.value=stored.alternative||'';steps=stored.steps??[...imports.map(()=>'import'),...edits.map(()=>'edit')];}
      for(const item of imports)service.attach?.(item);
      await redraw();
    }
    panel.hidden=false;refresh();status.textContent=room()?'Choose an item or a catalog product.':'Open a room to place furniture.';
  }
  function cancel(){pending=null;ghost?.remove();ghost=null;host.removeAttribute('data-review-placing');}
  const currentItem=()=>state.design.instances.find(i=>i.id===items.value);
  function choose(mode) {
    if(!room())throw Error('Open a room first.');
    const item=mode==='place'?null:currentItem();
    if(mode!=='place'&&!item)throw Error('Select a placed item.');
    const asset=state.catalog.assets.find(a=>a.id===(item?.assetRevision??catalog.value));
    if(!asset)throw Error('Select a catalog product.');
    return {mode,item,asset,angle:item?.yawDeg??0};
  }
  async function begin(mode){
    const next=choose(mode);
    if(next.asset.placementEnvelope?.support==='wall'){
      status.textContent='Pick a wall face to mount this item.';
      const p=new URLSearchParams(getParams());p.delete('view');const destination=room().id;await navigate(p);
      const hit=await stage.pickSurface();if(room()?.id!==destination)throw Error('The destination room changed.');await place(next,poseOnSurface(state,hit,destination,next.asset.id,next.angle));return;
    }
    const p=new URLSearchParams(getParams());p.set('view','plan');await navigate(p);
    pending=next;host.dataset.reviewPlacing='true';status.textContent='Point at the destination. Scroll to turn 15°. Click to place, or press Escape.';
  }
  function at(event){
    const svg=event.target.closest('svg[data-level-id]');if(!pending||!svg||svg.dataset.levelId!==room()?.levelId)return;
    const ctm=svg.getScreenCTM();if(!ctm)return;
    const p=new DOMPoint(event.clientX,event.clientY).matrixTransform(ctm.inverse());
    const [xMm,yMm]=levelToRoom(room(),[p.x,-p.y]);
    return {svg,pose:{roomId:room().id,xMm,yMm,zMm:pending.item?.zMm??-(pending.asset.placementEnvelope?.minMm[2]??0),yawDeg:pending.angle}};
  }
  function draw(event){
    const target=at(event);if(!target)return;
    const poly=footprint(state,room(),{...target.pose,assetRevision:pending.asset.id});if(!poly)return;
    if(!ghost){ghost=document.createElementNS('http://www.w3.org/2000/svg','polygon');ghost.setAttribute('fill','#23917666');ghost.setAttribute('stroke','#075f48');ghost.setAttribute('stroke-width','10');ghost.style.pointerEvents='none';target.svg.append(ghost);}
    ghost.setAttribute('points',poly.map(([x,y])=>x+','+(-y)).join(' '));
  }
  function wheel(e){if(!at(e))return;e.preventDefault();e.stopImmediatePropagation();pending.angle=(pending.angle+(e.deltaY>=0?15:-15)+360)%360;draw(e);}
  function click(e){const target=at(e);if(!target){
    if(!panel.hidden && !pending && e.target.dataset?.instanceId && state.design.instances.some(i=>i.id===e.target.dataset.instanceId)){
      e.stopImmediatePropagation();items.value=e.target.dataset.instanceId;
    }
    return;
  }e.stopImmediatePropagation();const next=pending;cancel();void run(()=>place(next,target.pose));}
  function escape(e){if(e.key==='Escape'&&pending){e.stopImmediatePropagation();cancel();status.textContent='Placement cancelled.';void considerIncoming();}}
  async function change(edit){
    edits.push(edit);steps.push('edit');invalidate();
    try{await redraw();}catch(error){edits.pop();steps.pop();invalidate();await redraw();throw error;}
    if(edit.type==='place_furniture')items.value=edit.instance.id;
    onDraft?.();status.textContent='Unsaved layout.';
  }
  async function place(next,pose){
    if(next.mode==='move')await change({type:'move_furniture',id:next.item.id,pose});
    else await change({type:'place_furniture',instance:{...pose,id:crypto.randomUUID(),assetRevision:next.asset.id}});
  }
  const toggle=button('Furniture',()=>run(open));tools.append(toggle);
  const review=button('Review layout',()=>run(async()=>{
    if(!edits.length&&!imports.length)throw Error('Place, move or import an item first.');
    op??=crypto.randomUUID();const id=op;remember();
    const result=await service.review({revisionId,branch,alternative:alternative.value.trim(),operationId:id,edits:copy(edits),imports:copy(imports)});
    if(op!==id)throw Error('The layout changed during review. Review it again before saving.');
    reviewed=result;
    remember();save.disabled=false;status.textContent=reviewed.summary;
  }));
  const save=button('Save reviewed layout',()=>run(async()=>{
    const result=await service.save(reviewed);sessionStorage.removeItem(key);service.openSaved(result);
  }));save.disabled=true;
  alternative.placeholder='Use current branch';alternative.oninput=invalidate;
  const importer=createReviewImport({onImport:async item=>{
    if(importing || busy || applyingRemote)throw Error('Finish the current edit before importing a product.');importing=true;
    try{if(!state.catalog.assets.some(a=>a.id===item.asset.id)){imports.push(item);steps.push('import');service.attach?.(item);invalidate();await redraw();catalog.value=item.asset.id;}
      onDraft?.();status.textContent='Product added to this draft. Review the layout to save it.';}
    finally{importing=false;void considerIncoming();}
  }});
  panel.append(button('Close furniture',()=>{panel.hidden=true;cancel();stage.cancelPick();}),
    labelled('Catalog product',catalog),button('Place',()=>run(()=>begin('place'))),importer,
    labelled('Placed item',items),...['Move','Duplicate'].map(label=>button(label,()=>run(()=>begin(label.toLowerCase())))),
    button('Remove',()=>run(()=>{if(!currentItem())throw Error('Choose an item.');return change({type:'remove_furniture',id:items.value});})),
    button('Undo',()=>run(async()=>{const step=steps.pop();if(!step)return;if(step==='edit')edits.pop();else imports.pop();invalidate();await redraw();onDraft?.();})),
    labelled('Save as alternative',alternative),labelled('Share layout draft with this review',sharing),decisions,review,save,status);
  const listeners=[['pointermove',draw],['wheel',wheel],['click',click]];
  for(const [type,fn]of listeners)host.addEventListener(type,fn,{capture:true,passive:false});
  window.addEventListener('keydown',escape,true);
  sharing.onchange=()=>{if(!sharing.checked){decisions.hidden=true;followed=undefined;}else void considerIncoming();onDraft?.();};
  async function applyIncoming(draft){
    const previous={edits,steps};
    edits=copy(draft.edits);steps=[...imports.map(()=>'import'),...edits.map(()=>'edit')];
    try{await redraw();}catch(error){({edits,steps}=previous);await redraw();throw error;}
    followed=copy(edits);dismissed=undefined;
    if(incoming===draft)incoming=null;
    decisions.hidden=true;invalidate();status.textContent='Shared draft received.';
  }
  async function considerIncoming(){
    if(disposed || busy || importing || pending || applyingRemote || !sharing.checked || !base || !incoming)return;
    const next=incoming;
    if(same(next.edits,dismissed)){incoming=null;return;}
    if(same(next.edits,edits)){followed=copy(edits);incoming=null;decisions.hidden=true;return;}
    if(imports.length || !(isPrefix(edits,next.edits) || same(edits,followed))){
      decisions.hidden=false;return;
    }
    applyingRemote=true;
    try{await applyIncoming(next);}catch(error){if(incoming===next)incoming=null;status.textContent=error.message;}
    finally{applyingRemote=false;if(incoming && incoming!==next)void considerIncoming();}
  }
  return {refresh,sharedDraft:()=>sharing.checked&&base&&imports.length===0?{revision:revisionId,edits:copy(edits)}:null,
    async receiveDraft(draft){
      if(draft?.revision!==revisionId||!Array.isArray(draft.edits)||draft.edits.length>100)return;
      if(draft.edits.some(e=>!['move_furniture','place_furniture','remove_furniture'].includes(e?.type)))return;
      incoming=copy(draft);await considerIncoming();
    },
    dispose(){disposed=true;cancel();toggle.remove();panel.remove();window.removeEventListener('keydown',escape,true);for(const [t,fn]of listeners)host.removeEventListener(t,fn,true);}
  };
}
