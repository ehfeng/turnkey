import {poseOnSurface} from './surface-placement.mjs';
import {createFurniturePanel} from './review-furniture-panel.mjs';
import {mountFurnitureGestures} from './review-furniture-gestures.mjs';
import {registerReviewFurnitureTools,validateReviewFurnitureEdits} from './review-furniture-tools.mjs';
import {readFurnitureHistory,furnitureBase,furnitureSnapshot,furnitureChanges} from './review-furniture-draft.mjs';
import {learnShortcut} from './keyboard-hints.mjs';

const copy=value=>structuredClone(value);
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
const isPrefix=(prefix,full)=>prefix.length<=full.length && prefix.every((e,i)=>same(e,full[i]));

export function mountReviewFurniture({host,tools,stage,state,revisionId,branch,projectId,lengthUnit,service,getParams,navigate,onDraft}) {
  const ui=createFurniturePanel({host,tools,state,lengthUnit,onImport,act});
  const {panel,status,items,sharing,alternative,decisions}=ui;
  if(service.allowImports===false)ui.add.hidden=true;
  const loadError=document.createElement('output');
  loadError.setAttribute('role','alert');
  const room=()=>state.model.rooms.find(r=>'room/'+r.id===getParams().get('scope'));
  const currentItem=()=>state.design.instances.find(i=>i.id===items.value);
  const scope=[service.editorId,branch,revisionId];
  const key='turnkey:layout:'+JSON.stringify(projectId?[projectId,...scope]:scope);
  const oldKey='turnkey:layout:'+JSON.stringify(scope);
  let base, draft, history={undo:[],redo:[]}, changes=[], revision, operationId, reviewed;
  let busy=false, disposed=false, pickingWall=false, connection, incoming, followed, dismissed, activeScope;
  // Redrawing the plan can move focus back to the document body.
  const ownsKey=e=>!e.defaultPrevented&&!e.isComposing&&!e.altKey&&
    (e.target===document.body||e.target===ui.toggle||host.contains(e.target))&&
    !e.target.closest?.('input,textarea,select,[contenteditable],dialog[open],details[open]');
  const gestures=mountFurnitureGestures({
    host,state,room,currentItem,status,ownsKey,showHints:ui.showHints,visible:()=>!panel.hidden,
    enabled:()=>!panel.hidden && !!base && !busy && !disposed,
    select:ui.select,commit:(next,pose,shortcut)=>run(()=>place(next,pose),shortcut),onCancel:considerIncoming,
  });

  function update() {
    ui.update({busy:busy&&!pickingWall,changes:changes.length+(draft?.imports.length??0),
      previous:history.undo.at(-1),next:history.redo.at(-1)});
  }
  function remember() {
    try {
      if(history.undo.length||history.redo.length)sessionStorage.setItem(key,JSON.stringify({
        ...history,operationId,reviewed,alternative:alternative.value,selectedId:items.value,
      }));
      else sessionStorage.removeItem(key);
      if(oldKey!==key)sessionStorage.removeItem(oldKey);
    } catch {
      status.textContent='Browser storage unavailable or full. Keep this tab open until you save.';
    }
  }
  function invalidate() {
    operationId=reviewed=undefined;
    remember();
  }
  function refresh() {
    gestures.cancel();
    if(!base)return;
    const nextScope=getParams().get('scope');
    if(activeScope!==nextScope) {
      activeScope=nextScope;
      revision=crypto.randomUUID();
      status.textContent=room()?'Choose a product or drag a piece in Plan.':'Choose a room to arrange furniture.';
      if(pickingWall)stage.cancelPick();
    }
    ui.refresh(room(),items.value);
    gestures.refresh();
    update();
  }
  async function exclusive(fn) {
    if(disposed||busy)throw Error('Wait for the current edit to finish.');
    busy=true;
    update();
    try {return await fn();}
    finally {busy=false;update();considerIncoming();}
  }
  function run(fn,shortcut) {
    return exclusive(fn).then(result=>{
      if(shortcut)learnShortcut(shortcut);
      return result;
    }).catch(error=>{
      if(fn===open && panel.hidden && !disposed) {
        loadError.textContent=error.message+' Click Furniture to retry.';
        ui.toggle.after(loadError);
      } else status.textContent=error.message;
    });
  }

  // Project one candidate into the existing viewer. On failure, neither the
  // undo cursor nor the stored draft moves. Plan edits need no 3D asset fetch.
  async function draw(snapshot) {
    state.design=snapshot.design;
    state.catalog=snapshot.catalog;
    if(getParams().get('view')!=='plan')await stage.update(state,room()?.id??null);
    if(!disposed)await navigate(getParams());
  }
  async function project(next,selectedId,message,{signal,restore=false}={}) {
    const candidate=furnitureSnapshot(base,next.undo);
    const delta=furnitureChanges(base.design,candidate.design);
    if(!restore && (delta.length>100 || candidate.imports.length>8))
      throw Error('Save this layout first. A single save supports 100 changes and 8 imports.');
    const previous=draft??{design:state.design,catalog:state.catalog};
    const before=items.value;
    gestures.cancel();
    signal?.throwIfAborted();
    try {
      await draw(candidate);
      signal?.throwIfAborted();
      if(disposed)throw Error('Furniture editor closed.');
    } catch(error) {
      if(!disposed) {
        await draw(previous);
        ui.refresh(room(),before);
        gestures.refresh();
      }
      throw error;
    }
    draft=candidate;
    changes=delta;
    history=next;
    revision=crypto.randomUUID();
    ui.refresh(room(),selectedId);
    gestures.refresh();
    status.textContent=message;
    if(!restore)invalidate();
    onDraft?.();
  }

  async function open() {
    loadError.remove();
    let selectedId=items.value;
    if(!base) {
      const loaded=await service.load(revisionId);
      if(disposed)return;
      if(!Array.isArray(loaded?.catalog?.assets)||!Array.isArray(loaded?.design?.instances))throw Error('The pinned furniture catalog is unavailable.');
      base=furnitureBase(loaded,state);
      let stored;
      try {stored=JSON.parse(sessionStorage.getItem(key)??sessionStorage.getItem(oldKey)??'null');}
      catch {status.textContent='Could not read the stored draft.';}
      if(stored) {
        ({operationId,reviewed}=stored);
        alternative.value=stored.alternative||'';
        selectedId=stored.selectedId;
      }
      try {
        const restored=readFurnitureHistory(stored);
        for(const step of [...restored.undo,...restored.redo])if(step.product)service.attach?.(step.product);
        await project(restored,selectedId,'',{restore:true});
      } catch(error) {base=undefined;throw error;}
    }
    if(disposed)return;
    panel.hidden=false;
    revision=crypto.randomUUID();
    ui.refresh(room(),selectedId);
    gestures.refresh();
    status.textContent=room()?'Choose a product or drag a piece in Plan.':'Choose a room to arrange furniture.';
    connection=new AbortController();
    try {
      const registration=await registerReviewFurnitureTools({
        state,revisionId,branch,signal:connection.signal,
        read:()=>({revision,roomId:room()?.id,selectedId:items.value||null,sharing:sharing.checked,changes,
          dirty:!!(changes.length||draft.imports.length),canUndo:!!history.undo.length,
          undoSource:history.undo.at(-1)?.source??(history.undo.length?'user':null),
          busy,editable:!panel.hidden&&!disposed&&!busy&&!gestures.pending}),
        apply:(edits,options)=>agentEdit(options,()=>change(edits,'agent',options)),
        undo:options=>agentEdit(options,()=>travel('undo',options)),
      });
      ui.agent.hidden=!registration.available;
    } catch {
      status.textContent='Browser agent tools unavailable. You can still arrange furniture here.';
    }
  }
  function close() {
    connection?.abort();
    panel.hidden=true;
    gestures.cancel();
    stage.cancelPick();
    update();
    ui.toggle.focus();
  }
  function agentEdit({expectedRevision,signal},fn) {
    signal.throwIfAborted();
    if(expectedRevision!==revision || gestures.pending || panel.hidden)throw Error('Read the current furniture draft before editing.');
    return exclusive(fn);
  }

  async function change(edits,source='user',options={}) {
    if(source==='user')validateReviewFurnitureEdits(state,edits);
    const last=edits.at(-1);
    const selectedId=last.instance?.id??last.id;
    const step={source,edits,before:items.value,after:selectedId};
    await project({undo:[...history.undo,step],redo:[]},selectedId,
      source==='agent'?'Agent edited the draft. Undo reverts the whole batch.':'Drag to move or grab a corner to rotate.',options);
  }
  function travel(direction,options) {
    const back=direction==='undo',other=back?'redo':'undo';
    const step=history[direction].at(-1);
    if(!step)return;
    const next={[direction]:history[direction].slice(0,-1),[other]:[...history[other],step]};
    return project(next,back?step.before:step.after,
      (back?'Undid ':'Redid ')+(step.source==='agent'?'agent edits.':step.product?'product import.':'layout change.'),options);
  }
  function onImport(product) {
    return exclusive(async()=>{
      if(!state.catalog.assets.some(a=>a.id===product.asset.id)) {
        service.attach?.(product);
        const step={product,before:items.value,after:items.value};
        ui.search.value='';
        await project({undo:[...history.undo,step],redo:[]},items.value,'Added to the local library. Save layout to keep it.');
      }
      ui.add.open=false;
    });
  }

  function place(next,pose) {
    return change([next.mode==='move'
      ? {type:'move_furniture',id:next.item.id,pose}
      : {type:'place_furniture',instance:{...pose,id:crypto.randomUUID(),assetRevision:next.asset.id}}]);
  }
  async function begin(mode,assetId) {
    const destination=room()?.id;
    if(!destination)throw Error('Open a room first.');
    const item=mode==='place'?null:currentItem();
    if(mode!=='place'&&!item)throw Error('Select a placed item.');
    const asset=state.catalog.assets.find(a=>a.id===(item?.assetRevision??assetId));
    if(!asset)throw Error('Select a catalog product.');
    const next={mode,item,asset,angle:item?.yawDeg??0};
    const wall=asset.placementEnvelope?.support==='wall';
    const params=new URLSearchParams(getParams());
    if(wall)params.delete('view');else params.set('view','plan');
    await navigate(params);
    if(disposed||panel.hidden||room()?.id!==destination)return;
    if(!wall)return gestures.begin(next);
    status.textContent='Pick a wall face to mount this item.';
    ui.showHints('wall');
    pickingWall=true;update();
    try {
      const hit=await stage.pickSurface();
      if(room()?.id!==destination)throw Error('The destination room changed.');
      await place(next,poseOnSurface(state,hit,destination,asset.id,next.angle));
    } finally {pickingWall=false;ui.showHints(null);}
  }

  async function save() {
    gestures.cancel();
    gestures.refresh();
    operationId??=crypto.randomUUID();
    remember();
    if(!reviewed) {
      status.textContent='Checking layout…';
      reviewed=await service.review({revisionId,branch,alternative:alternative.value.trim(),operationId,
        edits:copy(changes),imports:copy(draft.imports)});
      remember();
    }
    if(disposed)return;
    status.textContent='Saving layout…';
    const result=await service.save(reviewed);
    try {sessionStorage.removeItem(key);sessionStorage.removeItem(oldKey);}catch {}
    base={design:draft.design,catalog:draft.catalog};
    draft=furnitureSnapshot(base,[]);
    history={undo:[],redo:[]};changes=[];
    revision=crypto.randomUUID();
    operationId=reviewed=undefined;
    status.textContent='Layout saved.';
    service.openSaved(result);
  }
  function act(action,value) {
    if(action==='close'||(action==='toggle'&&!panel.hidden)) {
      if(!busy||pickingWall)close();
      return;
    }
    if(busy)return;
    if(action==='toggle')return run(open);
    if(action==='select'){gestures.cancel();ui.select(value);gestures.refresh();return;}
    if(action==='keep'){dismissed=incoming?.edits;incoming=null;decisions.hidden=true;status.textContent='Kept your local draft.';return;}
    if(action==='accept') {
      const remote=incoming;
      incoming=null;
      decisions.hidden=true;
      return run(()=>applyIncoming(remote));
    }
    if(action==='room'&&value) {
      const p=new URLSearchParams(getParams());
      p.set('scope','room/'+value);p.set('view','plan');
      return run(()=>navigate(p));
    }
    if(action==='save')return run(save);
    if(action==='undo'||action==='redo')return run(()=>travel(action));
    if(action==='remove')return run(()=>change([{type:'remove_furniture',id:items.value}]));
    if(['place','move','duplicate'].includes(action))return run(()=>begin(action,value));
  }
  function shortcuts(e) {
    if(panel.hidden||busy||gestures.pending||e.repeat||e.ctrlKey===e.metaKey||
      e.key.toLowerCase()!=='z'||!ownsKey(e))return;
    const direction=e.shiftKey?'redo':'undo';
    if(!history[direction].length)return;
    e.preventDefault();
    run(()=>travel(direction),'furniture.'+direction);
  }
  window.addEventListener('keydown',shortcuts);
  alternative.oninput=invalidate;
  sharing.onchange=()=>{
    revision=crypto.randomUUID();
    if(!sharing.checked){decisions.hidden=true;followed=undefined;}
    else considerIncoming();
    onDraft?.();
  };
  async function applyIncoming(remote) {
    if(!remote)return;
    if(remote.edits.length)validateReviewFurnitureEdits({...state,...base},remote.edits);
    const replace=draft.imports.length>0 || !isPrefix(draft.edits,remote.edits);
    const edits=copy(replace?remote.edits:remote.edits.slice(draft.edits.length));
    const undo=[...history.undo,{source:'shared',before:items.value,replace,edits}];
    await project({undo,redo:[]},null,'Shared draft received.');
    followed=copy(remote.edits);
    dismissed=undefined;
    decisions.hidden=true;
  }
  function considerIncoming() {
    if(disposed||busy||gestures.pending||!sharing.checked||!draft||!incoming)return;
    const next=incoming;
    if(same(next.edits,dismissed)){incoming=null;return;}
    if(same(next.edits,draft.edits)){followed=copy(draft.edits);incoming=null;decisions.hidden=true;return;}
    if(draft.imports.length || !(isPrefix(draft.edits,next.edits)||same(draft.edits,followed))) {
      decisions.hidden=false;
      return;
    }
    incoming=null;
    return run(()=>applyIncoming(next));
  }
  return {
    refresh,
    sharedDraft:()=>sharing.checked&&draft&&!draft.imports.length
      ? {revision:revisionId,edits:copy(draft.edits.length>100?changes:draft.edits)}:null,
    receiveDraft(remote) {
      if(remote?.revision!==revisionId||!Array.isArray(remote.edits)||remote.edits.length>100)return;
      if(remote.edits.some(e=>!['move_furniture','place_furniture','remove_furniture'].includes(e?.type)))return;
      incoming=copy(remote);
      return considerIncoming();
    },
    dispose() {
      disposed=true;
      connection?.abort();
      gestures.dispose();stage.cancelPick();
      window.removeEventListener('keydown',shortcuts);
      ui.toggle.remove();panel.remove();loadError.remove();
    },
  };
}
